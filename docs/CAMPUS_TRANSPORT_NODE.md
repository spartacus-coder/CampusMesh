# Campus Transport Node Guide (Reticulum `rnsd` + RNode LoRa)

> **Status:** Operational guide for campus operators. `@reticulum/core` / `@reticulum/lxmf` are **not yet bundled** in CampusMesh because those packages are licensed **EUPL-1.2**, which requires maintainer sign-off before adding to our Apache-2.0 monorepo.

A spare laptop, desktop, or Raspberry Pi on campus can act as a **Reti­culum transport node & LXMF propagation node**, giving students encrypted store-and-forward messaging across campus via Wi-Fi/LAN or an optional **RNode** LoRa board with zero recurring server costs.

---

## 1. Prerequisites

- Python 3.10+ on Linux, macOS, or Windows (Raspberry Pi OS recommended for 24/7 uptime)
- Optional: An RNode-compatible LoRa board (e.g., Heltec V3, LilyGO T-Beam, RAK4631 flashed with RNode firmware)

## 2. Install Reticulum & LXMF

```bash
pip install rns lxmf
```

Generate the initial config by running `rnsd` once and stopping it (`Ctrl+C`):

```bash
rnsd
```

## 3. Configure `~/.reticulum/config`

Enable transport mode and expose a local campus TCP interface. Never hard-code a single volunteer public entrypoint — pick 2–3 active community entrypoints from live directories such as `directory.rns.recipes` or `rmap.world` and connect with `bootstrap_only = yes` so you remain a good network citizen.

```ini
[reticulum]
  enable_transport = Yes
  share_instance = Yes

[interfaces]
  # Local campus LAN auto-discovery (zero internet)
  [[Campus AutoInterface]]
    type = AutoInterface
    enabled = Yes

  # Local TCP server for Desktop/Android CampusMesh nodes
  [[Campus TCP Server]]
    type = TCPServerInterface
    enabled = Yes
    listen_ip = 0.0.0.0
    listen_port = 4242

  # Optional: RNode LoRa radio (check local ISM band regulations!)
  [[Campus RNode LoRa]]
    type = RNodeInterface
    enabled = No
    port = /dev/ttyUSB0
    frequency = 867200000     # Adjust for your region (e.g. 865-867 IN, 868 EU, 915 US)
    bandwidth = 125000
    txpower = 7
    spreadingfactor = 8
    codingrate = 5

  # Optional: 2-3 live community entrypoints (verify availability first)
  # [[Community Entrypoint 1]]
  #   type = TCPClientInterface
  #   enabled = Yes
  #   target_host = <verify from live directory>
  #   target_port = 4242
  #   bootstrap_only = Yes
```

## 4. Good Network Citizen Rules

- Announce at most **once every 30 minutes** on shared public interfaces.
- Keep **2–3 upstream entrypoints** connected instead of flooding every directory node.
- Run **only end-to-end encrypted, signed payloads** across public propagation nodes.
- Never hard-code a single volunteer server inside client builds.

## 5. Bridging Browser Clients (PWA)

Browsers cannot open raw TCP sockets. To serve web PWA clients inside your campus network:

1. Connect via a CampusMesh **Desktop Hybrid Gateway** (`.exe`), or
2. Run a local TLS WebSocket-to-TCP bridge on the campus node restricted to your campus subnet.

## 6. Running as a Systemd Service (Linux / Raspberry Pi)

```ini
# /etc/systemd/system/rnsd.service
[Unit]
Description=Reticulum Network Stack Daemon
After=network.target

[Service]
ExecStart=/usr/bin/env rnsd
Restart=on-failure
User=pi

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now rnsd
```
