import 'package:flutter/material.dart';

import '../motion.dart';
import '../theme.dart';
import 'doc_viewer.dart';
import 'documents_service.dart';
import '../l10n.dart';

const _muted = Color(0xFF6B7280);
const _line = Color(0xFFE6E9EF);

/// Truck Documents: the papers of the truck the driver is driving (the
/// current trip's truck, else their assigned truck), from Our Fleet. Names,
/// numbers and the uploaded files only; nothing about expiry (user's choice).
class TruckDocumentsPage extends StatefulWidget {
  const TruckDocumentsPage({super.key, required this.service, this.onLoggedOut});

  final DocumentsService service;
  final VoidCallback? onLoggedOut;

  @override
  State<TruckDocumentsPage> createState() => _TruckDocumentsPageState();
}

class _TruckDocumentsPageState extends State<TruckDocumentsPage> {
  TruckDocuments? _data;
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
      final data = await widget.service.truckDocuments();
      if (mounted) setState(() => _data = data);
    } on DocumentsProblem catch (e) {
      if (e.loggedOut) {
        widget.onLoggedOut?.call();
        if (mounted) Navigator.of(context).maybePop();
        return;
      }
      if (mounted) setState(() => _error = e.message);
    } catch (_) {
      if (mounted) setState(() => _error = tr("Couldn't load the truck's documents."));
    }
  }

  Future<void> _open(TruckDoc d) async {
    if (_opening) return;
    setState(() => _opening = true);
    await showDocFile(
      context,
      load: () => widget.service.truckFile(d.key),
      title: tr(d.name),
      tempName: 'truck_${d.key}',
      onLoggedOut: widget.onLoggedOut,
    );
    if (mounted) setState(() => _opening = false);
  }

  BoxDecoration get _cardDecoration => BoxDecoration(
    color: Colors.white,
    borderRadius: BorderRadius.circular(24),
    border: Border.all(color: _line),
    boxShadow: [
      BoxShadow(color: kNavy.withValues(alpha: 0.07), blurRadius: 24, offset: const Offset(0, 10)),
      BoxShadow(color: kNavy.withValues(alpha: 0.04), blurRadius: 4, offset: const Offset(0, 1)),
    ],
  );

  Widget _chip(IconData icon) => Container(
    width: 40,
    height: 40,
    decoration: BoxDecoration(color: kGold.withValues(alpha: 0.14), borderRadius: BorderRadius.circular(12)),
    child: Icon(icon, color: const Color(0xFFA9831F), size: 22),
  );

  @override
  Widget build(BuildContext context) {
    final data = _data;
    return Scaffold(
      backgroundColor: Colors.white,
      appBar: AppBar(
        backgroundColor: Colors.white,
        surfaceTintColor: Colors.white,
        foregroundColor: kNavy,
        title: Text(
          tr('Truck Documents'),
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
                if (data == null && _error == null)
                  const Padding(
                    padding: EdgeInsets.only(top: 80),
                    child: Center(child: CircularProgressIndicator(color: kNavy, strokeWidth: 2.5)),
                  )
                else if (data == null)
                  _message(_error!, retry: true)
                else if (data.truck == null)
                  _message(tr('No truck assigned to you yet. Ask the office.'))
                else ...[
                  Reveal(child: _truckCard(data)),
                  const SizedBox(height: 16),
                  Reveal(index: 1, child: _documentsCard(data)),
                  const SizedBox(height: 20),
                  Text(
                    tr('Something wrong? Ask the office to update it in Our Fleet.'),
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

  Widget _message(String text, {bool retry = false}) => Padding(
    padding: const EdgeInsets.only(top: 60),
    child: Column(
      children: [
        Text(
          text,
          textAlign: TextAlign.center,
          style: const TextStyle(fontSize: 14, color: _muted),
        ),
        if (retry) ...[
          const SizedBox(height: 8),
          TextButton(
            onPressed: _load,
            style: TextButton.styleFrom(foregroundColor: kNavy),
            child: Text(tr('Try again'), style: TextStyle(fontWeight: FontWeight.w600)),
          ),
        ],
      ],
    ),
  );

  /// The truck number, and which truck it is (this trip's, or the assigned one).
  Widget _truckCard(TruckDocuments d) => Container(
    padding: const EdgeInsets.fromLTRB(20, 18, 20, 20),
    decoration: _cardDecoration,
    child: Row(
      children: [
        _chip(Icons.local_shipping_outlined),
        const SizedBox(width: 14),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                tr('TRUCK'),
                style: TextStyle(
                  fontSize: 12.5,
                  fontWeight: FontWeight.w700,
                  letterSpacing: notEnglish ? 0 : 1.4,
                  color: kNavy,
                ),
              ),
              const SizedBox(height: 4),
              Text(
                d.truck!,
                style: TextStyle(
                  fontSize: 22,
                  fontWeight: FontWeight.w700,
                  color: kNavy,
                  letterSpacing: notEnglish ? 0 : 0.5,
                ),
              ),
              const SizedBox(height: 2),
              Text(
                d.source == 'trip'
                    ? tr('On your trip {trip}', {'trip': d.tripId ?? ''}).trim()
                    : tr('Your assigned truck'),
                style: const TextStyle(fontSize: 12.5, color: _muted),
              ),
            ],
          ),
        ),
      ],
    ),
  );

  /// The seven documents, one row each: name, number, View / Not uploaded.
  Widget _documentsCard(TruckDocuments d) {
    final rows = <Widget>[];
    for (final doc in d.documents) {
      if (rows.isNotEmpty) rows.add(const Divider(height: 1, color: _line));
      rows.add(_row(doc));
    }
    return Container(
      padding: const EdgeInsets.fromLTRB(20, 18, 12, 8),
      decoration: _cardDecoration,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              _chip(Icons.folder_outlined),
              const SizedBox(width: 12),
              Text(
                tr('DOCUMENTS'),
                style: TextStyle(
                  fontSize: 12.5,
                  fontWeight: FontWeight.w700,
                  letterSpacing: notEnglish ? 0 : 1.4,
                  color: kNavy,
                ),
              ),
            ],
          ),
          const SizedBox(height: 8),
          ...rows,
        ],
      ),
    );
  }

  Widget _row(TruckDoc doc) {
    final dim = doc.notApplicable;
    final Widget trailing;
    if (doc.notApplicable) {
      trailing = Padding(
        padding: EdgeInsets.only(right: 8),
        child: Text(tr('Not needed'), style: TextStyle(fontSize: 13, color: _muted)),
      );
    } else if (doc.uploaded) {
      trailing = Pressable(
        scale: 0.92,
        child: TextButton.icon(
          key: Key('view-${doc.key}'),
          onPressed: () => _open(doc),
          icon: const Icon(Icons.visibility_outlined, size: 18),
          label: Text(tr('View'), style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600)),
          style: TextButton.styleFrom(foregroundColor: kNavy),
        ),
      );
    } else {
      trailing = Padding(
        padding: EdgeInsets.only(right: 8),
        child: Text(tr('Not uploaded'), style: TextStyle(fontSize: 13, color: _muted)),
      );
    }
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 10),
      child: Row(
        children: [
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  tr(doc.name),
                  style: TextStyle(fontSize: 15, fontWeight: FontWeight.w600, color: dim ? _muted : kNavy),
                ),
                if (doc.notApplicable || doc.number != null) ...[
                  const SizedBox(height: 2),
                  Text(
                    doc.notApplicable ? tr('Not needed for this truck') : doc.number!,
                    style: const TextStyle(fontSize: 12.5, color: _muted),
                  ),
                ],
              ],
            ),
          ),
          trailing,
        ],
      ),
    );
  }
}
