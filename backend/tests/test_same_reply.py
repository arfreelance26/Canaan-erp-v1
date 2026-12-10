"""The "nothing changed" (304) reply for re-fetched lists (main._SameReply)."""
import uuid


def _get(api, url, tag=None):
    return api.client.get(url, headers={**api.headers, **({"If-None-Match": tag} if tag else {})})


def test_an_unchanged_list_answers_304_without_a_body(api):
    first = _get(api, "/branches")
    assert first.status_code == 200 and first.headers["etag"]
    again = _get(api, "/branches", first.headers["etag"])
    assert again.status_code == 304 and again.content == b""
    assert again.headers["etag"] == first.headers["etag"]


def test_any_change_sends_the_whole_new_list(api):
    first = _get(api, "/branches")
    api.post("/branches", json={"name": f"PYTEST SAME {uuid.uuid4().hex[:6].upper()}"})
    after = _get(api, "/branches", first.headers["etag"])
    assert after.status_code == 200 and after.json() != first.json()
    assert after.headers["etag"] != first.headers["etag"]


def test_the_fingerprint_matches_even_when_the_host_marks_it(api):
    tag = _get(api, "/branches").headers["etag"]
    for asked in (f"W/{tag}", tag[:-1] + '-gzip"', f'"other", {tag}'):
        assert _get(api, "/branches", asked).status_code == 304, asked


def test_a_stale_or_foreign_fingerprint_gets_the_full_reply(api):
    res = _get(api, "/branches", '"0000"')
    assert res.status_code == 200 and isinstance(res.json(), list)


def test_errors_files_and_writes_are_left_alone(api):
    missing = _get(api, "/trucks/999999999")
    assert missing.status_code == 404 and "etag" not in missing.headers
    res = api.client.post("/branches", headers={**api.headers, "If-None-Match": "*"},
                          json={"name": f"PYTEST SAME {uuid.uuid4().hex[:6].upper()}"})
    assert res.status_code in (200, 201) and "etag" not in res.headers


def test_compressed_replies_still_carry_the_fingerprint(api):
    first = api.client.get("/branches", headers={**api.headers, "Accept-Encoding": "gzip"})
    assert first.status_code == 200 and first.headers["etag"]
    again = api.client.get("/branches", headers={**api.headers, "Accept-Encoding": "gzip",
                                                 "If-None-Match": first.headers["etag"]})
    assert again.status_code == 304
