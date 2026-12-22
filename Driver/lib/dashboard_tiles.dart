import 'package:flutter/material.dart';

import 'attendance/month_page.dart';
import 'attendance/month_service.dart';
import 'documents/documents_service.dart';
import 'documents/my_documents_page.dart';
import 'documents/truck_documents_page.dart';
import 'l10n.dart';
import 'motion.dart';
import 'theme.dart';

/// The buttons under the Trip Card: the two document cards side by side, then
/// Attendance across the full width. Apply Leave was removed (user, 2026-12-20).
class DashboardTiles extends StatelessWidget {
  const DashboardTiles({super.key, required this.documents, required this.attendance, this.onLoggedOut});

  final DocumentsService documents;
  final MonthAttendanceService attendance;
  final VoidCallback? onLoggedOut;

  static const tiles = [
    (label: 'My Documents', hint: 'Licence, Aadhaar & more', icon: Icons.badge_outlined),
    (label: 'Truck Documents', hint: 'RC, FC, Insurance, Permit', icon: Icons.assignment_outlined),
    (label: 'Attendance', hint: 'Your days this month', icon: Icons.calendar_month_outlined),
  ];

  @override
  Widget build(BuildContext context) {
    Widget tile(int i) => Reveal(index: i, offset: 14, scale: 0.97, child: _card(context, i));

    return Column(
      children: [
        Row(
          children: [
            Expanded(child: tile(0)),
            const SizedBox(width: 14),
            Expanded(child: tile(1)),
          ],
        ),
        const SizedBox(height: 14),
        tile(2),
      ],
    );
  }

  Widget _card(BuildContext context, int i) => SmallCard(
    key: Key('tile-${tiles[i].label}'),
    label: tr(tiles[i].label),
    hint: tr(tiles[i].hint),
    icon: tiles[i].icon,
    onTap: () => Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => i == 0
            ? MyDocumentsPage(service: documents, onLoggedOut: onLoggedOut)
            : i == 1
            ? TruckDocumentsPage(service: documents, onLoggedOut: onLoggedOut)
            : AttendanceMonthPage(service: attendance, onLoggedOut: onLoggedOut),
      ),
    ),
  );
}

/// A small white card button, styled like the cards above it: a gold icon
/// chip with an arrow beside it, then the name in capitals (like ATTENDANCE
/// and CURRENT TRIP) and a short muted line under it.
class SmallCard extends StatelessWidget {
  const SmallCard({super.key, required this.label, required this.hint, required this.icon, required this.onTap});

  final String label;
  final String hint;
  final IconData icon;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final radius = BorderRadius.circular(22);
    return Pressable(
      scale: 0.96,
      child: Container(
        height: 132,
        decoration: BoxDecoration(
          color: Colors.white,
          borderRadius: radius,
          border: Border.all(color: const Color(0xFFE6E9EF)),
          boxShadow: [
            BoxShadow(color: kNavy.withValues(alpha: 0.07), blurRadius: 20, offset: const Offset(0, 8)),
            BoxShadow(color: kNavy.withValues(alpha: 0.04), blurRadius: 4, offset: const Offset(0, 1)),
          ],
        ),
        child: Material(
          color: Colors.transparent,
          child: InkWell(
            borderRadius: radius,
            splashColor: kGold.withValues(alpha: 0.12),
            highlightColor: kGold.withValues(alpha: 0.06),
            onTap: onTap,
            child: Padding(
              padding: const EdgeInsets.fromLTRB(16, 16, 14, 16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Container(
                        width: 42,
                        height: 42,
                        decoration: BoxDecoration(
                          color: kGold.withValues(alpha: 0.14),
                          borderRadius: BorderRadius.circular(13),
                        ),
                        child: Icon(icon, color: const Color(0xFFA9831F), size: 22),
                      ),
                      const Spacer(),
                      const Icon(Icons.arrow_forward_rounded, size: 18, color: Color(0xFFB4BAC6)),
                    ],
                  ),
                  const Spacer(),
                  Text(
                    label.toUpperCase(),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 12.5,
                      fontWeight: FontWeight.w700,
                      letterSpacing: notEnglish ? 0 : 1.0,
                      color: kNavy,
                    ),
                  ),
                  const SizedBox(height: 3),
                  Text(
                    hint,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(fontSize: 11.5, fontWeight: FontWeight.w500, color: Color(0xFF8A93A3)),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
