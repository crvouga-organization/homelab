provider "cloudflare" { api_token = var.cloudflare_api_token }
provider "vault" {
  address = var.vault_address
  token   = var.vault_token
}

locals {
  origin_bindings = [
    { type = "plain_text", name = "ORIGINS", text = jsonencode({ for id, origin in cloudflare_dns_record.origin : id => "https://${origin.name}" }) },
    { type = "secret_text", name = "ORIGIN_TOKENS", text = jsonencode({ for id, token in random_password.origin : id => token.result }) },
    { type = "secret_text", name = "ACCESS_CLIENT_ID", text = cloudflare_zero_trust_access_service_token.gateway.client_id },
    { type = "secret_text", name = "ACCESS_CLIENT_SECRET", text = cloudflare_zero_trust_access_service_token.gateway.client_secret },
    {
      type = var.client_token == null ? "plain_text" : "secret_text"
      name = var.client_token == null ? "ALLOW_ANONYMOUS" : "CLIENT_TOKEN"
      text = var.client_token == null ? "true" : var.client_token
    },
  ]
}

# The Worker is the one packaged with this release of homelab.
resource "cloudflare_workers_script" "gateway" {
  account_id          = var.cloudflare_account_id
  script_name         = "inference"
  main_module         = "worker.mjs"
  content_type        = "application/javascript+module"
  content             = file("${path.module}/../ansible/inference/edge/worker.mjs")
  compatibility_date  = "2026-01-01"
  compatibility_flags = ["fetch_redirect_error", "enable_request_signal"]
  bindings            = sensitive(local.origin_bindings)
  lifecycle { prevent_destroy = true }
}

resource "cloudflare_workers_script_subdomain" "gateway" {
  account_id       = var.cloudflare_account_id
  script_name      = cloudflare_workers_script.gateway.script_name
  enabled          = false
  previews_enabled = false
}

resource "cloudflare_workers_route" "gateway" {
  zone_id = var.cloudflare_zone_id
  pattern = "${var.public_hostname}/*"
  script  = cloudflare_workers_script.gateway.script_name
  lifecycle { prevent_destroy = true }
}

# The route answers every request, so the record only has to exist and be
# proxied; the address is a documentation placeholder that reaches nothing.
resource "cloudflare_dns_record" "public" {
  zone_id    = var.cloudflare_zone_id
  name       = var.public_hostname
  type       = "A"
  content    = "192.0.2.1"
  ttl        = 1
  proxied    = true
  depends_on = [cloudflare_workers_route.gateway]
  lifecycle { prevent_destroy = true }
}

resource "random_password" "origin" {
  for_each = var.origins
  length   = 48
  special  = false
}

resource "cloudflare_zero_trust_access_service_token" "gateway" {
  account_id = var.cloudflare_account_id
  name       = "inference-gateway"
  duration   = "8760h"
}

resource "cloudflare_zero_trust_access_policy" "gateway" {
  account_id = var.cloudflare_account_id
  name       = "inference-gateway"
  decision   = "non_identity"
  include    = [{ service_token = { token_id = cloudflare_zero_trust_access_service_token.gateway.id } }]
}

resource "cloudflare_zero_trust_access_application" "origin" {
  for_each         = var.origins
  account_id       = var.cloudflare_account_id
  name             = "inference-${each.key}"
  domain           = each.value
  type             = "self_hosted"
  session_duration = "1h"
  policies         = [{ id = cloudflare_zero_trust_access_policy.gateway.id, precedence = 1 }]
  lifecycle { prevent_destroy = true }
}

resource "cloudflare_zero_trust_tunnel_cloudflared" "origin" {
  for_each   = var.origins
  account_id = var.cloudflare_account_id
  name       = "inference-${each.key}"
  config_src = "cloudflare"
  lifecycle { prevent_destroy = true }
}

# Each origin listens on loopback only; the tunnel forwards its one hostname
# there and answers anything else with 404.
resource "cloudflare_zero_trust_tunnel_cloudflared_config" "origin" {
  for_each   = var.origins
  account_id = var.cloudflare_account_id
  tunnel_id  = cloudflare_zero_trust_tunnel_cloudflared.origin[each.key].id
  config = {
    ingress = [
      { hostname = cloudflare_zero_trust_access_application.origin[each.key].domain, service = "http://127.0.0.1:11436" },
      { service = "http_status:404" },
    ]
  }
}

resource "cloudflare_dns_record" "origin" {
  for_each = cloudflare_zero_trust_tunnel_cloudflared_config.origin
  zone_id  = var.cloudflare_zone_id
  name     = var.origins[each.key]
  type     = "CNAME"
  content  = "${each.value.tunnel_id}.cfargotunnel.com"
  ttl      = 1
  proxied  = true
  lifecycle { prevent_destroy = true }
}

data "cloudflare_zero_trust_tunnel_cloudflared_token" "origin" {
  for_each   = var.origins
  account_id = var.cloudflare_account_id
  tunnel_id  = cloudflare_zero_trust_tunnel_cloudflared.origin[each.key].id
}

# One document per worker and purpose, so a worker's Vault policy can grant its
# own two and no other's.
resource "vault_kv_secret_v2" "origin" {
  for_each  = var.origins
  mount     = var.vault_mount
  name      = "${var.vault_prefix}/origins/${each.key}"
  data_json = jsonencode({ ORIGIN_TOKEN = random_password.origin[each.key].result })
  lifecycle { prevent_destroy = true }
}

resource "vault_kv_secret_v2" "tunnel" {
  for_each  = var.origins
  mount     = var.vault_mount
  name      = "${var.vault_prefix}/tunnels/${each.key}"
  data_json = jsonencode({ TUNNEL_TOKEN = data.cloudflare_zero_trust_tunnel_cloudflared_token.origin[each.key].token })
  lifecycle { prevent_destroy = true }
}
