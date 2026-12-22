import 'package:flutter/material.dart';

import '../motion.dart';
import '../theme.dart';
import 'doc_viewer.dart';
import 'documents_service.dart';
import '../l10n.dart';

const _muted = Color(0xFF6B7280);
const _line = Color(0xFFE6E9EF);
const _soft = Color(0xFFF4F6F9);
const _green = Color(0xFF12805C);
const _amber = Color(0xFFB7791F);
const _red = Color(0xFFB42318);

String _date(DateTime d) => '${d.day} ${monthShort(d.month)} ${d.year}';

/// "123456789012" -> "1234 5678 9012", like on the Aadhaar card. Anything
/// that isn't 12 digits is shown as saved.
String aadhaarGroups(String? number) {
  if (number == null) return '';
  final digits = number.replaceAll(RegExp(r'\s'), '');
  if (!RegExp(r'^\d{12}$').hasMatch(digits)) return number;
  return '${digits.substring(0, 4)} ${digits.substring(4, 8)} ${digits.substring(8)}';
}

/// The licence turns amber this many days before it runs out.
const int kLicenceWarnDays = 30;

/// Valid / Expires in N days (within [kLicenceWarnDays]) / Expires today / Expired.
({String text, Color color}) licenceStatus(DateTime? expiry, DateTime today) {
  if (expiry == null) return (text: tr('No expiry date'), color: _muted);
  final days = DateTime(
    expiry.year,
    expiry.month,
    expiry.day,
  ).difference(DateTime(today.year, today.month, today.day)).inDays;
  if (days < 0) return (text: tr('Expired'), color: _red);
  if (days == 0) return (text: tr('Expires today'), color: _red);
  if (days <= kLicenceWarnDays) {
    return (text: days == 1 ? tr('Expires tomorrow') : tr('Expires in {n} days', {'n': days}), color: _amber);
  }
  return (text: tr('Valid'), color: _green);
}

/// My Documents: the driver's licence, Aadhaar and other details from Our
/// Drivers. Read-only; the office changes them in the ERP.
class MyDocumentsPage extends StatefulWidget {
  const MyDocumentsPage({super.key, required this.service, this.onLoggedOut});

  final DocumentsService service;
  final VoidCallback? onLoggedOut;

  @override
  State<MyDocumentsPage> createState() => _MyDocumentsPageState();
}

class _MyDocumentsPageState extends State<MyDocumentsPage> {
  MyDocuments? _docs;
  String? _error;
  bool _opening = false;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() => _error = null);
    try {
      final docs = await widget.service.myDocuments();
      if (mounted) setState(() => _docs = docs);
    } on DocumentsProblem catch (e) {
      if (e.loggedOut) {
        widget.onLoggedOut?.call();
        if (mounted) Navigator.of(context).maybePop();
        return;
      }
      if (mounted) setState(() => _error = e.message);
    } catch (_) {
      if (mounted) setState(() => _error = tr("Couldn't load your documents."));
    }
  }

  Future<void> _open(DocKind kind, String title) async {
    if (_opening) return;
    setState(() => _opening = true);
    await showDocFile(
      context,
      load: () => widget.service.file(kind),
      title: title,
      tempName: kind,
      onLoggedOut: widget.onLoggedOut,
    );
    if (mounted) setState(() => _opening = false);
  }

  @override
  Widget build(BuildContext context) {
    final docs = _docs;
    return Scaffold(
      backgroundColor: Colors.white,
      appBar: AppBar(
        backgroundColor: Colors.white,
        surfaceTintColor: Colors.white,
        foregroundColor: kNavy,
        title: Text(
          tr('My Documents'),
          style: TextStyle(fontSize: 18, fontWeight: FontWeight.w600, color: kNavy),
        ),
      ),
      body: Stack(
        children: [
          RefreshIndicator(
            color: kNavy,
            onRefresh: _load,
            child: ListView(
              physics: const AlwaysScrollableScrollPhysics(),
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 32),
              children: [
                if (docs == null && _error == null)
                  const Padding(
                    padding: EdgeInsets.only(top: 80),
                    child: Center(child: CircularProgressIndicator(color: kNavy, strokeWidth: 2.5)),
                  )
                else if (docs == null)
                  _errorBox(_error!)
                else ...[
                  // The cards come in one after another (user, 2026-12-20).
                  Reveal(child: _licenceCard(docs)),
                  const SizedBox(height: 16),
                  Reveal(index: 1, child: _aadhaarCard(docs)),
                  const SizedBox(height: 16),
                  Reveal(index: 2, child: _otherCard(docs)),
                  const SizedBox(height: 20),
                  Text(
                    tr('Something wrong? Ask the office to update it in Our Drivers.'),
                    textAlign: TextAlign.center,
                    style: TextStyle(fontSize: 13, color: _muted),
                  ),
                ],
              ],
            ),
          ),
          // Opening a file: a soft white veil fades in and out (built only
          // while opening, so no hidden spinner keeps drawing).
          Positioned.fill(
            child: AnimatedSwitcher(
              duration: Motion.quick,
              child: _opening
                  ? const ColoredBox(
                      key: ValueKey('veil'),
                      color: Color(0x33FFFFFF),
                      child: Center(child: CircularProgressIndicator(color: kNavy, strokeWidth: 2.5)),
                    )
                  : const SizedBox.shrink(),
            ),
          ),
        ],
      ),
    );
  }

  Widget _errorBox(String message) => Padding(
    padding: const EdgeInsets.only(top: 60),
    child: Column(
      children: [
        Text(
          message,
          textAlign: TextAlign.center,
          style: const TextStyle(fontSize: 14, color: _muted),
        ),
        const SizedBox(height: 8),
        TextButton(
          onPressed: _load,
          style: TextButton.styleFrom(foregroundColor: kNavy),
          child: Text(tr('Try again'), style: TextStyle(fontWeight: FontWeight.w600)),
        ),
      ],
    ),
  );

  Widget _card({
    required IconData icon,
    required String title,
    ({String text, Color color})? status,
    required List<Widget> children,
  }) {
    return Container(
      padding: const EdgeInsets.fromLTRB(20, 18, 20, 20),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(24),
        border: Border.all(color: _line),
        boxShadow: [
          BoxShadow(color: kNavy.withValues(alpha: 0.07), blurRadius: 24, offset: const Offset(0, 10)),
          BoxShadow(color: kNavy.withValues(alpha: 0.04), blurRadius: 4, offset: const Offset(0, 1)),
        ],
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Container(
                width: 40,
                height: 40,
                decoration: BoxDecoration(
                  color: kGold.withValues(alpha: 0.14),
                  borderRadius: BorderRadius.circular(12),
                ),
                child: Icon(icon, color: const Color(0xFFA9831F), size: 22),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      title,
                      style: TextStyle(
                        fontSize: 12.5,
                        fontWeight: FontWeight.w700,
                        letterSpacing: notEnglish ? 0 : 1.4,
                        color: kNavy,
                      ),
                    ),
                    // Status under the title, like ATTENDANCE and CURRENT TRIP on the Dashboard.
                    if (status != null) ...[
                      const SizedBox(height: 3),
                      Row(
                        key: const Key('licence-status'),
                        children: [
                          Container(
                            width: 6,
                            height: 6,
                            decoration: BoxDecoration(color: status.color, shape: BoxShape.circle),
                          ),
                          const SizedBox(width: 6),
                          Flexible(
                            child: Text(
                              status.text,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: status.color),
                            ),
                          ),
                        ],
                      ),
                    ],
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(height: 18),
          ...children,
        ],
      ),
    );
  }

  Widget _value(String label, String? value, {double size = 17}) => Column(
    crossAxisAlignment: CrossAxisAlignment.start,
    children: [
      Text(label, style: const TextStyle(fontSize: 11.5, color: _muted)),
      const SizedBox(height: 3),
      Text(
        (value == null || value.isEmpty) ? '—' : value,
        style: TextStyle(
          fontSize: size,
          fontWeight: FontWeight.w600,
          color: kNavy,
          letterSpacing: notEnglish ? 0 : 0.3,
        ),
      ),
    ],
  );

  Widget _viewButton({required bool uploaded, required String label, required VoidCallback onTap}) {
    if (!uploaded) {
      return Container(
        padding: const EdgeInsets.symmetric(vertical: 13),
        decoration: BoxDecoration(color: _soft, borderRadius: BorderRadius.circular(14)),
        child: Text(
          tr('Not uploaded yet'),
          textAlign: TextAlign.center,
          style: TextStyle(fontSize: 13.5, color: _muted, fontWeight: FontWeight.w500),
        ),
      );
    }
    return Pressable(
      child: OutlinedButton.icon(
        onPressed: onTap,
        icon: const Icon(Icons.visibility_outlined, size: 19),
        label: Text(label, style: const TextStyle(fontSize: 14.5, fontWeight: FontWeight.w600)),
        style: OutlinedButton.styleFrom(
          foregroundColor: kNavy,
          side: const BorderSide(color: _line),
          minimumSize: const Size.fromHeight(48),
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
        ),
      ),
    );
  }

  Widget _licenceCard(MyDocuments d) {
    final status = licenceStatus(d.licenceExpiry, DateTime.now());
    return _card(
      icon: Icons.badge_outlined,
      title: tr('DRIVING LICENCE'),
      status: status,
      children: [
        _value(tr('Licence No'), d.licenceNumber),
        const SizedBox(height: 14),
        _value(tr('Valid Till'), d.licenceExpiry == null ? null : _date(d.licenceExpiry!), size: 15),
        const SizedBox(height: 18),
        _viewButton(
          uploaded: d.licenceUploaded,
          label: tr('View Licence'),
          onTap: () => _open('licence', tr('Driving Licence')),
        ),
      ],
    );
  }

  Widget _aadhaarCard(MyDocuments d) => _card(
    icon: Icons.fingerprint,
    title: tr('AADHAAR'),
    children: [
      _value(tr('Aadhaar No'), d.aadhaarNumber == null ? null : aadhaarGroups(d.aadhaarNumber)),
      const SizedBox(height: 18),
      _viewButton(uploaded: d.aadhaarUploaded, label: tr('View Aadhaar'), onTap: () => _open('aadhaar', tr('Aadhaar'))),
    ],
  );

  Widget _otherCard(MyDocuments d) {
    Widget row(String label, String? value) => Padding(
      padding: const EdgeInsets.symmetric(vertical: 9),
      child: Row(
        children: [
          Expanded(
            child: Text(label, style: const TextStyle(fontSize: 14, color: _muted)),
          ),
          Text(
            (value == null || value.isEmpty) ? '—' : value,
            style: const TextStyle(fontSize: 14.5, fontWeight: FontWeight.w600, color: kNavy),
          ),
        ],
      ),
    );
    return _card(
      icon: Icons.description_outlined,
      title: tr('OTHER DETAILS'),
      children: [
        row(tr('PAN'), d.panNumber),
        const Divider(height: 1, color: _line),
        row(tr('ESI'), d.esiNumber),
        const Divider(height: 1, color: _line),
        row(tr('Form 11'), d.form11 == null ? null : tr(d.form11!)),
        const Divider(height: 1, color: _line),
        row(tr('Agreement Signed'), d.agreementSigned == null ? null : tr(d.agreementSigned!)),
      ],
    );
  }
}
