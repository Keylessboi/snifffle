# Phone access over Tailscale

OpenCode listens on `127.0.0.1:49374` only and requires a password. Tailscale Serve exposes it over HTTPS to your tailnet only.

1. Sign this machine in: `sudo tailscale up --accept-dns=false --operator=$USER` and open the printed link.
2. Install Tailscale on the phone and sign in to the same account.
3. Run `scripts/remote.sh`. The first time, Tailscale may print a link to enable HTTPS for your tailnet; open it and run the script again.
4. Open the printed pairing link on the phone. It works once and expires in 5 minutes. The browser stays signed in for 30 days.

If your phone cannot resolve the `ts.net` name (seen on the first Pixel tested; Android's Private DNS is a common cause), run `scripts/remote.sh --ip`. That link uses `http://<tailnet IP>:49374`. The browser calls it "Not secure" because it cannot see Tailscale's encryption; use it only with Tailscale on. This route worked from the phone.

Anyone with a paired session can run an agent on this machine. Lock your phone. To sign out every device, set a new password with `opencode service set password`.
Do not use `tailscale funnel` or `opencode pair --remote`; both publish to the internet.

Turn phone access off:

```bash
tailscale serve reset
```

On a Chromebook, the Linux VM stops when the device sleeps, shuts down or Linux is closed, so the phone can only connect while it is awake with Linux running. After a restart run `scripts/remote.sh` again. An always-on server avoids this.
