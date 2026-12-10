"""Overview → Quick Summary (quick_summary.py): the company at a glance. Admin only."""
from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

import quick_summary
from database import get_db
from security import require_roles

router = APIRouter(prefix="/quick-summary", tags=["Quick Summary"], dependencies=[Depends(require_roles())])


@router.get("")
def get_quick_summary(db: Session = Depends(get_db)):
    """Read-only: every figure is worked out live from the departments' own tables."""
    return quick_summary.build(db)
