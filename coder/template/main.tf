# CapyAP AP desk: the Coder workspace Capy works in.
#
# The workspace holds no bank or database credentials. It gets:
#   - AGENTS.md: Capy's standard operating procedure (read by Coder Agents)
#   - .mcp.json: the CapyAP tool server, called with a scoped clerk token
# Every tool call the agent makes is sent to CapyAP's policy hook by the Coder
# control plane before it runs.

terraform {
  required_providers {
    coder = {
      source = "coder/coder"
    }
    docker = {
      source = "kreuzwerker/docker"
    }
  }
}

variable "capyap_mcp_url" {
  description = "CapyAP MCP endpoint, as seen from inside the workspace."
  type        = string
  default     = "http://127.0.0.1:4100/mcp"
}

variable "capyap_mcp_token" {
  description = "Scoped clerk token for the CapyAP MCP endpoint."
  type        = string
  sensitive   = true
}

variable "workspace_image" {
  type    = string
  default = "codercom/enterprise-base:ubuntu"
}

variable "host_network" {
  description = "Linux: share the host network. Docker Desktop (Mac/Windows): set to false and reach the host as host.docker.internal."
  type        = bool
  default     = true
}

provider "docker" {}

data "coder_provisioner" "me" {}
data "coder_workspace" "me" {}
data "coder_workspace_owner" "me" {}

locals {
  desk = "/home/coder/ap-desk"
  # On a bridge network the workspace reaches Coder through host.docker.internal instead of localhost.
  init_script = var.host_network ? coder_agent.main.init_script : replace(coder_agent.main.init_script, "/localhost|127\\.0\\.0\\.1/", "host.docker.internal")
  mcp_json = jsonencode({
    mcpServers = {
      capyap = {
        type    = "http"
        url     = var.capyap_mcp_url
        headers = { Authorization = "Bearer ${var.capyap_mcp_token}" }
      }
    }
  })
}

resource "coder_agent" "main" {
  arch = data.coder_provisioner.me.arch
  os   = "linux"
  dir  = local.desk

  startup_script = <<-EOT
    set -eu
    mkdir -p ${local.desk}
    echo '${base64encode(file("${path.module}/AGENTS.md"))}' | base64 -d > ${local.desk}/AGENTS.md
    echo '${base64encode(local.mcp_json)}' | base64 -d > ${local.desk}/.mcp.json
    chmod 600 ${local.desk}/.mcp.json
  EOT

  display_apps {
    vscode          = false
    vscode_insiders = false
    web_terminal    = true
    ssh_helper      = false
  }

  metadata {
    display_name = "CapyAP tools"
    key          = "capyap"
    script       = "curl -s -o /dev/null -w '%%{http_code}' ${replace(var.capyap_mcp_url, "/mcp", "/health")} | grep -q 200 && echo reachable || echo down"
    interval     = 30
    timeout      = 5
  }
}

resource "docker_container" "workspace" {
  count    = data.coder_workspace.me.start_count
  image    = var.workspace_image
  name     = "coder-${data.coder_workspace_owner.me.name}-${lower(data.coder_workspace.me.name)}"
  hostname = data.coder_workspace.me.name
  # Reach the local Coder and CapyAP services: host networking on Linux, host.docker.internal elsewhere.
  network_mode = var.host_network ? "host" : "bridge"
  dynamic "host" {
    for_each = var.host_network ? [] : [1]
    content {
      host = "host.docker.internal"
      ip   = "host-gateway"
    }
  }
  entrypoint = ["sh", "-c", local.init_script]
  env        = ["CODER_AGENT_TOKEN=${coder_agent.main.token}"]
}
