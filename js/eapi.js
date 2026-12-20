"use strict";

/**
 * Minimal Arista eAPI client for the browser (JSON-RPC `runCmds`, version 1).
 *
 * Needs, on the switch:
 *   management api http-commands
 *      cors allowed-origin <this page's origin>   (or "all" while developing)
 * and the switch's self-signed certificate accepted once in this browser.
 */

class EapiError extends Error {
  /** kind: "network" | "timeout" | "auth" | "http" | "command" */
  constructor(message, kind) {
    super(message);
    this.name = "EapiError";
    this.kind = kind;
  }
}

class EapiClient {
  constructor(address, username, password, { timeoutMs = 10000 } = {}) {
    this.baseUrl = EapiClient.normalizeAddress(address);
    this.endpoint = `${this.baseUrl}/command-api`;
    this.timeoutMs = timeoutMs;
    this._auth = "Basic " + EapiClient._base64(`${username}:${password}`);
    this._id = 0;
  }

  /** "10.0.0.1" → "https://10.0.0.1" (no trailing slash, no /command-api). */
  static normalizeAddress(address) {
    let url = String(address || "").trim().replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(url)) url = "https://" + url;
    return url.replace(/\/command-api$/, "");
  }

  static _base64(text) {
    // btoa only takes Latin-1; encode as UTF-8 first so any password works.
    const bytes = new TextEncoder().encode(text);
    let bin = "";
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin);
  }

  /**
   * Run commands in order. Returns one result object per command.
   * Configuration later goes through the same call, e.g.
   *   ["enable", "configure", "interface Ethernet1", "mtu 9214"]
   */
  async runCmds(cmds, format = "json") {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      method: "runCmds",
      params: { version: 1, cmds, format },
      id: String(++this._id),
    });
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), this.timeoutMs);
    let resp;
    try {
      resp = await fetch(this.endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: this._auth },
        body,
        signal: abort.signal,
        // Never send cookies or browser-cached logins along: only our header.
        credentials: "omit",
        cache: "no-store",
      });
    } catch (e) {
      if (abort.signal.aborted) {
        throw new EapiError(`The switch did not answer within ${this.timeoutMs / 1000}s`, "timeout");
      }
      // Browsers deliberately hide the reason: it's a certificate, CORS or network problem.
      throw new EapiError(`Can't reach ${this.baseUrl}`, "network");
    } finally {
      clearTimeout(timer);
    }

    if (resp.status === 401) throw new EapiError("Wrong username or password", "auth");
    if (!resp.ok) throw new EapiError(`HTTP ${resp.status} from the switch`, "http");

    const data = await resp.json();
    if (data.error) {
      const details = [];
      for (const item of data.error.data || []) {
        if (item && Array.isArray(item.errors)) details.push(...item.errors);
      }
      const msg = data.error.message || "eAPI error";
      throw new EapiError(details.length ? `${msg}: ${details.join("; ")}` : msg, "command");
    }
    return data.result;
  }
}
