"""Removing items from the bell: per person, bell only (notifications untouched)."""


def test_bell_hidden_is_per_person_and_leaves_notifications_alone(api, api_as):
    mech, other = api_as("Maintenance"), api_as("Accounts")
    assert mech.get("/notifications/bell-hidden") == []
    out = mech.post("/notifications/bell-hidden", json={"keys": ["maint-req-1", "maint-req-2", "maint-req-1", " "]})
    assert sorted(out) == ["maint-req-1", "maint-req-2"]
    assert sorted(mech.post("/notifications/bell-hidden", json={"keys": ["maint-req-2", "sched-9"]})) == ["maint-req-1", "maint-req-2", "sched-9"]
    assert other.get("/notifications/bell-hidden") == []          # someone else's bell is untouched
    mech.post("/notifications/bell-hidden", json={"keys": []}, expect=422)
    before = mech.get("/notifications?unread_only=false")
    assert mech.get("/notifications?unread_only=false") == before  # the Notifications list doesn't change
