# Arista switch dashboard

A browser-only dashboard for an Arista switch running EOS 4.18, built on eAPI.
No backend: the page calls the switch's eAPI directly with `fetch`.

Read-only for now:

- **Hardware strip**: CPU, memory (excluding cache), hottest temperature
  sensor, fans, PSU power draw, spanning-tree stability. Hover for details.
- **Per port**: traffic (bps, hover for pps), utilization, 5-minute
  sparkline, link state with time since the last change, speed, MTU,
  VLAN or Port-Channel membership (flagged if LACP isn't bundling), LLDP
  neighbor or learned MACs, drops and errors per second over the last
  minute (or the totals when quiet).
- **Port-Channels**: members up out of total.
- **Search**: port, description, VLAN, neighbor, or (part of) a MAC address
  in any format, to find where a device is plugged in.

## Switch setup (once)

1. eAPI enabled over HTTPS:

   ```
   management api http-commands
      protocol https
      no shutdown
   ```

2. Allow the page's origin (CORS). The origin must match the browser's
   address bar exactly; `localhost` and `127.0.0.1` are different origins.

   ```
   management api http-commands
      cors allowed-origin http://localhost:8000
   ```

   While developing, `cors allowed-origin all` works too (it also covers
   opening `index.html` from disk, origin `null`). The switch answers with
   `Access-Control-Allow-Credentials: true`, so with `all` any website open in
   your browser could talk to eAPI if the browser has a cached login for the
   switch. Don't `write memory` with `all`, and remove it when done:
   `no cors allowed-origin all`.

3. Accept the switch's self-signed certificate in your browser: open
   `https://<switch>` once and accept the warning. Until then every request
   fails with a generic network error.

## Run

Any static file server works; the page is plain HTML/CSS/JS, no build step.

```bash
python3 -m http.server 8000 --bind 127.0.0.1
```

Open http://localhost:8000 and sign in with the switch address, username and
password.

The address and username are remembered in `localStorage`. The password is
kept only in `sessionStorage` (cleared when the tab closes), and only if "Stay
signed in" is ticked. Requests use `credentials: "omit"`, so the browser never
attaches cookies or cached logins: only the page's own `Authorization` header.

## How rates are computed

Every second the page runs `show interfaces counters`. Every 5 s it adds
`show interfaces` (MTU, bandwidth, errors, link changes) and
`show interfaces status` (link state, VLAN / mode), and every 60 s
`show version` + `show hostname`. Separately, every 15 s it reads
environment (temperature, cooling, power), LLDP, Port-Channels, the MAC
table and spanning tree (`SLOW_CMDS` in `js/health.js`), and every 10 s
`show processes top once` as text for CPU and memory, because that one
isn't converted to JSON on 4.18.

Switch timestamps (link changes, STP) are converted with the switch's clock
offset, measured from `counterRefreshTime`, so a switch without NTP still
shows correct ages.

What EOS 4.18 gives us, measured on this 7050QX:

- The hardware refreshes all interface counters together, about every 2 s.
  Reads in between return the same values.
- No counter carries the time of that refresh. `counterRefreshTime` in
  `show interfaces` is just the time of the CLI read.
- `show interfaces counters rates` is averaged over the load-interval
  (5 minutes by default), so it isn't live.

So a poll where any counter moved marks a hardware refresh, placed halfway
between that poll and the previous one. Each port's rate is Δcounter / Δtime
between the oldest and newest refresh in the last 10 s (`RATE_WINDOW_S` in
`js/monitor.js`). Timing error is at most half a poll interval at each end of
the window, so the rate is a 10 s average accurate to within about ±5–10%.

Header totals count physical Ethernet ports only, so Port-Channel traffic
isn't counted twice. Error counts are cumulative since the last
`clear counters`.

## Layout

```
index.html       sign-in form + dashboard markup
css/style.css
js/eapi.js       EapiClient: runCmds over fetch, error kinds (network/auth/command…)
js/health.js     parsers for environment, LLDP, LACP, MAC table, STP, top
js/monitor.js    SwitchMonitor: polling schedule, rate math, history
js/app.js        UI: sign-in, rendering, filters
```

## Troubleshooting

- **"Can't reach the switch"**: the browser hides the reason. Check, in order:
  certificate accepted (open the switch address in a tab), `cors
  allowed-origin` matches the page's origin, switch reachable.
- **"Wrong username or password"**: HTTP 401 from eAPI.
- **Privileged commands fail** (`privileged mode required`): prefix the
  command list with `"enable"`; this will be needed for config changes.

## Next steps

- Per-port page: full `show interfaces Ethernet1`, transceiver levels
  (`show interfaces transceiver`), LLDP neighbor, MAC table entries.
- Config editing (MTU, access/trunk VLANs, Port-Channel membership,
  shutdown, description) through `configure session`, so every change is
  shown as a diff and committed atomically (or aborted).
