"""The Auditor's dashboard reads the audit backlog: Pending Audit's list, and
Audit Verified Trips. The Pending Audit page stays out of their menu."""


def test_auditor_reads_the_audit_backlog(api_as):
    auditor = api_as("Auditor")
    assert isinstance(auditor.get("/trips/pending-audit"), list)
    assert isinstance(auditor.get("/trips/audit-verified"), list)
    # Other roles without it are still refused.
    api_as("Maintenance").get("/trips/pending-audit", expect=403)
