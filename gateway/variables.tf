# Nothing about a fleet is written in this directory: its account, zone,
# hostnames and Vault live in the operator's own variables.

variable "state_passphrase" {
  type      = string
  sensitive = true
}

variable "cloudflare_api_token" {
  type      = string
  sensitive = true
}

variable "cloudflare_account_id" {
  type = string
}

variable "cloudflare_zone_id" {
  type        = string
  description = "The zone that holds the public and the origin hostnames."
}

variable "public_hostname" {
  type        = string
  description = "The hostname clients call; the Worker answers every path on it."
}

variable "origins" {
  type        = map(string)
  description = "Fleet worker ID => the origin hostname that worker's tunnel serves."
  validation {
    condition     = length(var.origins) > 0
    error_message = "Declare at least one origin."
  }
}

variable "vault_address" {
  type = string
}

variable "vault_token" {
  type      = string
  sensitive = true
}

variable "vault_mount" {
  type    = string
  default = "secret"
}

variable "vault_prefix" {
  type        = string
  default     = "inference"
  description = "Documents land at <prefix>/origins/<worker> and <prefix>/tunnels/<worker>, the paths fleet.json's inference-origin-token and inference-tunnel-token name."
}

variable "client_token" {
  type        = string
  sensitive   = true
  default     = null
  description = "Optional gateway bearer. Omit to allow anonymous clients."
  validation {
    condition     = var.client_token == null ? true : can(regex("^[!-~]{32,}$", var.client_token))
    error_message = "Use at least 32 printable ASCII characters without spaces."
  }
}
