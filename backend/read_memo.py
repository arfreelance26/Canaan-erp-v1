"""Remember pure database reads for the length of one calculation.

Profitability, Journey Profitability and their Excel work out every truck's
per-km rates and each truck's sheet order several times over in one request:
rates() alone asks for the same Basic / Advanced figures six times, each one
re-reading Fuel History, maintenance and documents. Inside `one_pass(db)` a
function marked `@per_pass` works its answer out once per set of arguments and
hands the same answer back; outside a pass it runs exactly as before.

Only for functions that read (never write) and whose answer every caller only
reads - a pass is one read-only calculation, so nothing it remembers can go
stale inside it.
"""
from __future__ import annotations

import functools
from contextlib import contextmanager

_KEY = "read_memo"


def _hashable(v):
    if isinstance(v, (list, tuple)):
        return tuple(_hashable(x) for x in v)
    if isinstance(v, (set, frozenset)):
        return ("set", tuple(sorted((_hashable(x) for x in v), key=repr)))
    if isinstance(v, dict):
        return ("dict", tuple(sorted(((k, _hashable(x)) for k, x in v.items()), key=repr)))
    return v


@contextmanager
def one_pass(db):
    """Remember @per_pass answers until the end of this block (nested blocks share the outer one)."""
    if _KEY in db.info:
        yield
        return
    db.info[_KEY] = {}
    try:
        yield
    finally:
        db.info.pop(_KEY, None)


def per_pass(fn):
    """fn(db, ...): inside one_pass(db), the same arguments give the remembered answer."""
    @functools.wraps(fn)
    def wrapper(db, *args, **kwargs):
        memo = getattr(db, "info", {}).get(_KEY) if db is not None else None
        if memo is None:
            return fn(db, *args, **kwargs)
        key = (fn.__module__, fn.__qualname__, _hashable(args), _hashable(kwargs))
        if key not in memo:
            memo[key] = fn(db, *args, **kwargs)
        return memo[key]
    return wrapper


def whole_call(fn):
    """An endpoint / function taking `db`: the whole call is one pass (for
    endpoints that ask several @per_pass helpers the same thing)."""
    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        db = kwargs.get("db", args[0] if args else None)
        if db is None or not hasattr(db, "info"):
            return fn(*args, **kwargs)
        with one_pass(db):
            return fn(*args, **kwargs)
    return wrapper
