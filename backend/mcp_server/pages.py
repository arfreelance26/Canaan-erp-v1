"""The sign-in page an Admin sees when connecting Claude."""
import secrets
from html import escape
from urllib.parse import urlsplit

from fastapi.responses import HTMLResponse

from mcp_server import config
from mcp_server.clients import Client, is_loopback

_STYLE = """
:root{color-scheme:light dark;--bg:#f4f5f8;--card:#fff;--text:#141929;--soft:#5a6275;--line:#d9dce5;--accent:#1b2b5e;--on:#fff;--bad:#b42318;--note:#fdf6e0}
@media (prefers-color-scheme:dark){:root{--bg:#090c14;--card:#141929;--text:#eef0f6;--soft:#a3abbd;--line:#2a3147;--accent:#2563eb;--bad:#ff8a7d;--note:#2b2613}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:16px;background:var(--bg);color:var(--text);font:16px/1.5 Inter,system-ui,sans-serif}
main{width:100%;max-width:420px;padding:28px;background:var(--card);border:1px solid var(--line);border-radius:24px}
h1{margin:0 0 8px;font-size:22px;line-height:1.3}p{margin:0 0 14px;color:var(--soft)}strong{color:var(--text)}
label{display:block;margin:14px 0 6px;font-weight:500}input{width:100%;padding:11px 12px;font:inherit;color:inherit;background:transparent;border:1px solid var(--line);border-radius:12px}
.buttons{display:flex;flex-direction:row-reverse;gap:10px;margin-top:22px}button{flex:1;padding:11px;font:inherit;font-weight:600;border-radius:12px;border:1px solid var(--line);background:transparent;color:inherit;cursor:pointer}
button.main{background:var(--accent);border-color:var(--accent);color:var(--on)}:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.bad{color:var(--bad);font-weight:500}.note{padding:12px 14px;border-radius:12px;background:var(--note);color:var(--text)}
"""


_READS = "It can't change anything."
_WRITES = ("<strong>It can also add, edit and delete records in the live ERP under your name</strong>, after showing you each change. "
           "Passwords, roles and files stay out of its reach.")


def _page(body: str, status: int) -> HTMLResponse:
    nonce = secrets.token_urlsafe(16)
    # Everything shown is escaped.
    csp = f"default-src 'none'; style-src 'nonce-{nonce}'; frame-ancestors 'none'; base-uri 'none'"
    return HTMLResponse(
        f'<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
        f'<meta name="robots" content="noindex"><title>Connect Claude to Canaan ERP</title><style nonce="{nonce}">{_STYLE}</style></head>'
        f"<body><main>{body}</main></body></html>",
        status_code=status, headers={"Content-Security-Policy": csp, "Cache-Control": "no-store"})


def error_page(message: str, status: int = 400) -> HTMLResponse:
    return _page(f"<h1>Claude can't be connected</h1><p>{escape(message)}</p><p>Close this page and start again from Claude.</p>", status)


def return_page(url: str) -> HTMLResponse:
    """Back to Claude after the form. A page and not a redirect: the hosting puts its
    own form-action rule on every reply, browsers apply that to a form's redirect too,
    and a correct sign-in then stopped here without a word (2026-12-23)."""
    link = escape(url)
    page = _page(f'<h1>Returning to Claude</h1><p>If nothing happens, <a href="{link}">continue to Claude</a>.</p>', 200)
    page.body = page.body.replace(b"</title>", f'</title><meta http-equiv="refresh" content="0;url={link}">'.encode(), 1)
    page.headers["content-length"] = str(len(page.body))
    page.headers["Referrer-Policy"] = "no-referrer"
    return page


def sign_in_page(client: Client, params: dict[str, str], error: str = "", status: int = 200) -> HTMLResponse:
    """params: the app's request, sent back with the form and checked again there."""
    redirect = params["redirect_uri"]
    if is_loopback(redirect):
        where = ("<p class=\"note\">You will return to <strong>an app on this computer</strong> "
                 f"({escape(urlsplit(redirect).netloc)}). Go on only if you just started this yourself, for example in Claude Code.</p>")
    else:
        where = f"<p>You will return to <strong>{escape(urlsplit(redirect).netloc)}</strong>.</p>"
    hidden = "".join(f'<input type="hidden" name="{escape(k)}" value="{escape(v)}">' for k, v in params.items())
    # The first button is the one the Enter key presses, so "Sign in" comes first.
    problem = f'<p class="bad" role="alert">{escape(error)}</p>' if error else ""
    return _page(
        f"<h1>Connect Claude to Canaan ERP</h1>"
        f"<p><strong>{escape(client.name)}</strong> is asking to read the ERP as you: trips, profit, fuel, maintenance, attendance, driver pay and documents. "
        f"{_WRITES if config.write_enabled() else _READS} What it reads is sent to Anthropic to answer you.</p>{where}{problem}"
        f'<form method="post" action="/oauth/authorize">{hidden}'
        f'<label for="u">ERP username</label><input id="u" name="username" autocomplete="username" autocapitalize="none" maxlength="150" autofocus>'
        f'<label for="p">Password</label><input id="p" name="password" type="password" autocomplete="current-password" maxlength="200">'
        f'<p>Admin accounts only.</p>'
        f'<div class="buttons"><button class="main" name="decision" value="allow">Sign in and connect</button><button name="decision" value="deny">Cancel</button></div></form>', status)
