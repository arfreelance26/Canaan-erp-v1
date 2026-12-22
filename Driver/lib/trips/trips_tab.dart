import 'package:flutter/material.dart';

import '../pill.dart';
import '../motion.dart';
import '../theme.dart';
import 'expenses_service.dart';
import 'trip_card.dart';
import 'trip_details_page.dart';
import 'trip_service.dart';
import 'update_expenses_page.dart' show rupees;
import '../l10n.dart';

const _muted = Color(0xFF6B7280);
const _line = Color(0xFFE6E9EF);

/// "November 2026"; trips with no date go under tr("No date").
String monthLabel(DateTime? d) => d == null ? tr('No date') : '${monthLong(d.month)} ${d.year}';

/// The Trips tab: the driver's trips, view only. Open trips first ("Now &
/// Upcoming"), then past ones by month, more loading as the driver scrolls.
class TripsTab extends StatefulWidget {
  const TripsTab({super.key, required this.service, required this.expenses, this.onLoggedOut, this.shown});

  final TripService service;

  /// Update Expenses (the trip page's Expenses card).
  final ExpensesService expenses;
  final VoidCallback? onLoggedOut;

  /// Fires each time the driver opens this tab: the list is fetched again, so
  /// a trip started, completed or given expenses elsewhere (the Dashboard)
  /// never shows old totals or status (user, 2026-12-15).
  final Listenable? shown;

  @override
  State<TripsTab> createState() => _TripsTabState();
}

class _TripsTabState extends State<TripsTab> with AutomaticKeepAliveClientMixin {
  List<TripRow> _open = const [];
  final List<TripRow> _past = [];
  bool _loaded = false;
  bool _hasMore = false;
  bool _loadingMore = false;
  String? _error;
  int _ask = 0;
  final _scroll = ScrollController();

  @override
  bool get wantKeepAlive => true;

  @override
  void initState() {
    super.initState();
    widget.shown?.addListener(_refresh);
    _refresh();
  }

  @override
  void didUpdateWidget(TripsTab old) {
    super.didUpdateWidget(old);
    if (old.shown != widget.shown) {
      old.shown?.removeListener(_refresh);
      widget.shown?.addListener(_refresh);
    }
  }

  @override
  void dispose() {
    widget.shown?.removeListener(_refresh);
    _scroll.dispose();
    super.dispose();
  }

  /// After a page lands: if the list doesn't reach far enough to scroll,
  /// scrolling can't ask for more, so ask now.
  void _fillScreen() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !_hasMore || _loadingMore || !_scroll.hasClients) return;
      if (_scroll.position.maxScrollExtent - _scroll.position.pixels < 400) _more();
    });
  }

  bool _loggedOut(TripProblem e) {
    if (e.loggedOut) widget.onLoggedOut?.call();
    return e.loggedOut;
  }

  Future<void> _refresh() async {
    final ask = ++_ask;
    setState(() => _error = null);
    try {
      final page = await widget.service.trips();
      if (!mounted || ask != _ask) return;
      setState(() {
        _open = page.open;
        _past
          ..clear()
          ..addAll(page.past);
        _hasMore = page.hasMore;
        _loaded = true;
      });
      _fillScreen();
    } on TripProblem catch (e) {
      if (_loggedOut(e)) return;
      if (mounted && ask == _ask) setState(() => _error = e.message);
    } catch (_) {
      if (mounted && ask == _ask) setState(() => _error = tr("Couldn't load your trips."));
    }
  }

  Future<void> _more() async {
    if (_loadingMore || !_hasMore) return;
    final ask = _ask;
    setState(() => _loadingMore = true);
    try {
      final page = await widget.service.trips(offset: _past.length);
      if (!mounted || ask != _ask) return;
      setState(() {
        _past.addAll(page.past);
        _hasMore = page.hasMore;
      });
      _fillScreen();
    } on TripProblem catch (e) {
      if (_loggedOut(e)) return;
      if (mounted) showProblemPill(Overlay.of(context, rootOverlay: true), e.message);
    } catch (_) {
      if (mounted) {
        showProblemPill(Overlay.of(context, rootOverlay: true), tr("Couldn't load more trips."));
      }
    } finally {
      if (mounted) setState(() => _loadingMore = false);
    }
  }

  Future<void> _openTrip(TripRow row) async {
    var changed = false;
    await Navigator.of(context).push<void>(
      MaterialPageRoute(
        builder: (_) => TripDetailsPage(
          tripId: row.tripId,
          service: widget.service,
          expenses: widget.expenses,
          onLoggedOut: widget.onLoggedOut,
          onExpensesChanged: () => changed = true,
        ),
      ),
    );
    if (changed && mounted) await _refresh(); // new expenses: fresh totals on the rows
  }

  @override
  Widget build(BuildContext context) {
    super.build(context);
    final children = <Widget>[];
    if (!_loaded && _error == null) {
      children.add(
        const Padding(
          padding: EdgeInsets.only(top: 80),
          child: Center(child: CircularProgressIndicator(color: kNavy, strokeWidth: 2.5)),
        ),
      );
    } else if (!_loaded) {
      children.add(_errorBox(_error!));
    } else if (_open.isEmpty && _past.isEmpty) {
      children.add(
        Padding(
          padding: EdgeInsets.only(top: 80),
          child: Text(
            tr('No trips yet.'),
            textAlign: TextAlign.center,
            style: TextStyle(fontSize: 14, color: _muted),
          ),
        ),
      );
    } else {
      // Each month's title and card come in one after another (user, 2026-12-20).
      Widget reveal(Widget w) => Reveal(key: ValueKey('reveal-${children.length}'), index: children.length, child: w);
      if (_open.isNotEmpty) {
        children
          ..add(reveal(_sectionTitle(tr('NOW & UPCOMING'))))
          ..add(reveal(_group(_open)));
      }
      // Past trips, one card per month.
      String? month;
      var batch = <TripRow>[];
      void flush() {
        if (batch.isEmpty) return;
        children
          ..add(
            reveal(
              _sectionTitle(
                '${month!.toUpperCase()} · ${batch.length == 1 ? tr('1 TRIP') : tr('{n} TRIPS', {'n': batch.length})}',
              ),
            ),
          )
          ..add(reveal(_group(batch)));
        batch = <TripRow>[];
      }

      for (final t in _past) {
        final m = monthLabel(t.date);
        if (m != month) {
          flush();
          month = m;
        }
        batch.add(t);
      }
      flush();
      if (_hasMore) {
        children.add(
          const Padding(
            padding: EdgeInsets.symmetric(vertical: 20),
            child: Center(child: CircularProgressIndicator(color: kNavy, strokeWidth: 2.5)),
          ),
        );
      }
    }

    return RefreshIndicator(
      color: kNavy,
      onRefresh: _refresh,
      child: NotificationListener<ScrollNotification>(
        // Load the next page when the driver nears the bottom.
        onNotification: (n) {
          if (n.metrics.pixels > n.metrics.maxScrollExtent - 400) _more();
          return false;
        },
        child: ListView(
          key: const Key('trips-list'),
          controller: _scroll,
          physics: const AlwaysScrollableScrollPhysics(),
          padding: EdgeInsets.fromLTRB(16, 0, 16, 32 + MediaQuery.paddingOf(context).bottom), // clear of the glass bar
          children: children,
        ),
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
        TextButton(
          onPressed: _refresh,
          style: TextButton.styleFrom(foregroundColor: kNavy),
          child: Text(tr('Try again'), style: TextStyle(fontWeight: FontWeight.w600)),
        ),
      ],
    ),
  );

  Widget _sectionTitle(String text) => Padding(
    padding: const EdgeInsets.fromLTRB(6, 18, 6, 10),
    child: Text(
      text,
      style: TextStyle(fontSize: 12, fontWeight: FontWeight.w700, letterSpacing: notEnglish ? 0 : 1.3, color: _muted),
    ),
  );

  Widget _group(List<TripRow> rows) {
    final items = <Widget>[];
    for (final r in rows) {
      if (items.isNotEmpty) items.add(const Divider(height: 1, indent: 18, endIndent: 18, color: _line));
      items.add(_row(r));
    }
    return Container(
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(20),
        border: Border.all(color: _line),
        boxShadow: [BoxShadow(color: kNavy.withValues(alpha: 0.05), blurRadius: 16, offset: const Offset(0, 6))],
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(children: items),
    );
  }

  Widget _row(TripRow r) {
    final from = (r.origin ?? '—').toUpperCase();
    final to = (r.destination ?? '—').toUpperCase();
    final facts = [if (r.date != null) shortDate(r.date!), if (r.truck != null) r.truck!, r.tripId].join('  ·  ');
    return InkWell(
      key: Key('trip-${r.tripId}'),
      onTap: () => _openTrip(r),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(18, 14, 12, 14),
        child: Row(
          children: [
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    '$from → $to',
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w700, color: kNavy),
                  ),
                  const SizedBox(height: 4),
                  Text(
                    facts,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(fontSize: 12.5, color: _muted),
                  ),
                  const SizedBox(height: 6),
                  Row(
                    children: [
                      Container(
                        width: 7,
                        height: 7,
                        decoration: BoxDecoration(color: statusColor(r.status), shape: BoxShape.circle),
                      ),
                      const SizedBox(width: 6),
                      Text(
                        trStatus(r.status),
                        style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600, color: statusColor(r.status)),
                      ),
                      if (r.expensesTotal > 0) ...[
                        const Spacer(),
                        Text(
                          '₹ ${rupees(r.expensesTotal)}',
                          key: Key('trip-spent-${r.tripId}'),
                          style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w700, color: kNavy),
                        ),
                      ],
                    ],
                  ),
                ],
              ),
            ),
            const Icon(Icons.chevron_right, color: Color(0xFFB4BCC8)),
          ],
        ),
      ),
    );
  }
}
