from sqlalchemy import text
def test_which_db(db):
    assert db.execute(text("SELECT DATABASE()")).scalar() == "canaan_pytest"
