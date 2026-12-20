# Arista switch dashboard

A browser-only dashboard for an Arista switch running EOS 4.18, built on eAPI.
No backend: the page calls the switch's eAPI directly with `fetch`.

Monitoring:

- **Hardware strip**: CPU, memory (excluding cache), hottest temperature
  sensor, fans, PSU power draw, spanning-tree stability. Hover for details;
  click Temp or Fans for every sensor and fan.
- **Cards**: ports up, throughput (one number: in and out track each other
  on a switch, both on hover), total traffic switched since boot (from the
  byte counters), ports dropping now.
- **Per port**: traffic (bps, hover for pps), total bytes since boot or the
  last `clear counters` (in/out and "since…" on hover), utilization, 5-minute
  sparkline, link state with time since the last change, speed, MTU,
  VLAN or Port-Channel membership (flagged if LACP isn't bundling), LLDP
  neighbor or learned MACs, drops and errors per second over the last
  minute (or the totals when quiet).
- **Port-Channels**: members up out of total.
- **Search**: port, description, VLAN, neighbor, or (part of) a MAC address
  in any format, to find where a device is plugged in.
- **Events tab**: the switch's syslog (Important / All, search, clickable
  ports) and alerts raised while the page is open: link down/up, LAG
  members lost, ports starting to drop or error, hardware problems, switch
  unreachable, new syslog errors. Badge on the tab; optional browser
  notifications.

Configuration:

- **Port panel** (click a port): description, enabled/shutdown, MTU,
  access/trunk mode, access VLAN, allowed and native VLANs, PortFast and
  BPDU Guard, Port-Channel membership with LACP mode; clear its counters.
- **Bulk edit**: tick ports in the table, then set any of the same fields
  (each "unchanged" unless filled) for all of them in one reviewed change.
  VLAN/STP settings are skipped for Port-Channel members and routed ports.
- **Clear all counters…** on the Ports tab.
- **Cooling** (click Temp or Fans): automatic fan speed, or fixed 30–100 %.
- **VLANs tab**: every VLAN with its ports and learned MACs. Create a VLAN,
  rename it, suspend/activate it, or delete it (VLAN 1 excepted). The panel
  lists the VLAN's ports (click one to jump to it) and warns which access
  ports would lose connectivity on suspend/delete.
- **Unsaved changes** in the header when running-config differs from
  startup-config, with the diff and a **Save to startup-config** button.
- **Config tab**: download running/startup config, save named snapshots in
  this browser, and compare any two of running, startup, a snapshot or an
  uploaded file (diff computed in the page, header comments ignored).
- **History**: every change made from this browser, with its commands and
  diff (kept in `localStorage`).

## How config changes work

Every edit goes through an EOS configuration session (`js/config.js`):

1. **Review**: the commands are staged in a new session (`dash-…`) and the
   switch's own diff is shown, with any warnings (e.g. "VLAN not found").
   Nothing is live yet. Invalid input is refused by the form or by the switch,
   and the session is discarded.
2. **Apply**: `commit`, or `commit timer 00:02:00` when *Revert automatically*
   is ticked. It's on by default for anything that can cut traffic (port
   changes beyond a description, suspending or deleting a VLAN) and forced
   on for the interface eAPI is reached through (Management1), so a change
   that cuts you off undoes itself.
3. **Keep / Revert now**: a bar at the bottom left counts down. *Keep*
   confirms (`configure session NAME commit`); *Revert now* rolls back at
   once (`configure session NAME abort`); doing nothing, or closing the tab,
   lets the switch roll back on its own. A reload picks the countdown back up.
4. **Save** is always a separate, explicit step, so until then a reboot also
   restores the saved config.

Staged sessions left behind by a closed tab are discarded at the next sign-in.

Note: on switched ports EOS 4.18 applies `mtu` to routed traffic only and
always reports 9214 for bridged ports; the form says so.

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
js/config.js     SwitchConfig: sessions, diff, commit/timer, save; form → commands
js/app.js        UI: sign-in, rendering, filters
js/panel.js      UI: drawer, shared review/apply flow, port panel, Keep/Revert bar, unsaved, history
js/vlans.js      UI: tabs, VLANs tab and VLAN panel
js/events.js     UI: Events tab (syslog), alerts and browser notifications
js/bulk.js       UI: port selection and bulk edit
js/backup.js     UI: Config tab (downloads, snapshots, compare, line diff)
js/cooling.js    UI: Cooling panel and fan control
```

## Troubleshooting

- **"Can't reach the switch"**: the browser hides the reason. Check, in order:
  certificate accepted (open the switch address in a tab), `cors
  allowed-origin` matches the page's origin, switch reachable.
- **"Wrong username or password"**: HTTP 401 from eAPI.
- **Privileged commands fail** (`privileged mode required`): prefix the
  command list with `"enable"`.
- **A change is stuck "waiting for confirmation"**: on the switch,
  `show configuration sessions` lists it; `configure session NAME commit`
  keeps it, `configure session NAME abort` reverts it.

