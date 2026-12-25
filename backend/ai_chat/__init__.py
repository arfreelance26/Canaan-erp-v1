"""The assistant's chat (Joshine, on the right side of every page).

The browser holds the conversation and runs the look-ups itself, as the
signed-in person (frontend/src/lib/ai/erpAgent.ts), so the assistant never sees
more than that person's own login gives. This side holds the Gemini key, what the
assistant is told, and which look-ups exist. It can look things up and open
pages; it can't change anything."""
