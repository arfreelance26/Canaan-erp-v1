"""Filling forms from what staff are given: a booking message (Assign Trip) or the
photos of a trip sheet (Trip Sheet Register).

The rule everywhere here: the model only COPIES what is written. It never picks a
record, never works out a figure and never saves. Everything after the reading is
ordinary code against our own records, and the person checks the ERP's normal form
and saves it themselves.

  gemini.py    the one place that talks to Google: key, limits, the request
  words.py     comparing what someone wrote with how we have it saved
  booking.py   a booking message -> customer, route, truck, container, price
  same.py      "book the others the same": the rest of a 5 x 20 job
  sheet.py     trip sheet photos -> the form's boxes, checked against the trip

Endpoints: routers/ai_fill.py. What was given, read and booked is kept in
models.AiRead, so a disputed booking can be looked up."""
