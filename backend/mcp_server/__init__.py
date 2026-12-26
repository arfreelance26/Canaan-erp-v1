"""Claude connector (MCP server): lets an Admin ask Claude about the live ERP.

Read-only, Admin accounts only, off unless MCP_ENABLED=1. Set-up, use and how to
cut access: docs/claude-connector.md.

    config.py    env switches, addresses, lifetimes and limits
    clients.py   app registration: a signed client id, nothing stored
    grants.py    sign-ins and their tokens (table mcp_grants), Admin re-checked each call
    erp.py       calls the ERP's own GET endpoints in-process, as that Admin
    shaping.py   picks fields, removes personal data, pages and caps the answers
    tools.py     the tools Claude sees
    protocol.py  the MCP messages (JSON-RPC)
    pages.py     the sign-in page's HTML
    routers/mcp.py  the HTTP endpoints that tie these together

Written without the official `mcp` package: it needs newer anyio / pydantic than
this backend's pinned FastAPI allows. No state is kept in memory between
requests, because production runs several Passenger processes.

With MCP_WRITE=1 it can also change things:
    catalogue   which of the ERP's endpoints are open, read from its routes
    changes     prepare -> the Admin's yes -> apply, and the record of each (mcp_changes)

The ERP's own chat gives a signed-in Admin the same tools, without the sign-in
here and whether or not MCP_ENABLED is set: ai_chat/connector.py.
"""
