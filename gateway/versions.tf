terraform {
  required_version = "~> 1.13.0"
  required_providers {
    cloudflare = { source = "cloudflare/cloudflare", version = "= 5.26.0" }
    random     = { source = "hashicorp/random", version = "= 3.8.1" }
    vault      = { source = "hashicorp/vault", version = "= 5.12.0" }
  }
  # The state holds every credential below, so it is stored encrypted. The
  # backend is configured at `tofu init` (-backend-config), never in this file.
  backend "s3" {}
  encryption {
    key_provider "pbkdf2" "state" { passphrase = var.state_passphrase }
    method "aes_gcm" "state" { keys = key_provider.pbkdf2.state }
    state {
      method   = method.aes_gcm.state
      enforced = true
    }
    plan {
      method   = method.aes_gcm.state
      enforced = true
    }
  }
}
