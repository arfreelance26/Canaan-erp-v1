"""The assistant's chat (Joshine, on the right side of every page).

The browser holds the conversation; this side holds the Gemini key, what the
assistant is told, and its tools, which run here as the person signed in:

    connector.py    an Admin: the Claude connector's tools, changes included
    role_tools.py   everyone else: look-ups of their own role's records only
    role_edits.py   and the edits their own pages allow, field by field
    pages.py        which role has which page
    tools.py        the instructions, and filling in the booking and trip sheet forms"""
