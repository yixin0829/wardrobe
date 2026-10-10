# Hosting on a tailnet

Wardrobe runs as a production build (`npm run serve`) bound to `127.0.0.1:4173`. Nothing listens on the LAN or the Tailscale IP directly; [Tailscale Serve](https://tailscale.com/kb/1312/serve) terminates HTTPS with the machine's `*.ts.net` certificate and proxies to loopback. Only devices on your tailnet can reach it.

## One machine, many services

Each service gets its own **HTTPS port** on the same MagicDNS name, all proxied to its own loopback port:

| Service  | Tailnet URL                           | Local upstream          |
| -------- | ------------------------------------- | ----------------------- |
| Homelab dashboard (`../homelab`) | `https://<machine>.<tailnet>.ts.net` (443) | `http://127.0.0.1:3000` |
| Wardrobe | `https://<machine>.<tailnet>.ts.net:8443` | `http://127.0.0.1:4173` |
| Home Assistant (Hyper-V VM) | `https://<machine>.<tailnet>.ts.net:8123` | `http://<ha-vm-ip>:8123` |

Port-per-service is used instead of path mounts (`--set-path /wardrobe`) because Wardrobe's assets and `/api` routes assume they live at the site root. A new service only needs an unused loopback port and an unused HTTPS port:

```bash
tailscale serve --bg --https=<port> http://127.0.0.1:<local-port>
```

Apps that are base-path aware can instead be mounted on 443 with `--set-path /<name>`.

## Setup

1. Log in: `tailscale up`. In the admin console, enable **MagicDNS** and **HTTPS certificates** (DNS page).
2. Start Wardrobe at every Windows logon (builds, then serves; logs go to `data/server.log`):
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts\install-tailnet-task.ps1
   ```
3. Publish it (persists across reboots):
   ```bash
   tailscale serve --bg --https=8443 http://127.0.0.1:4173
   ```
4. Check with `tailscale serve status`.

To remove: `tailscale serve --https=8443 off` and `Unregister-ScheduledTask Wardrobe`.

Vite's `preview.allowedHosts` accepts any `.ts.net` host, so renaming the machine needs no config change.
