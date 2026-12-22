import 'package:flutter/material.dart';

import '../motion.dart';
import '../theme.dart';
import 'month_service.dart';
import '../l10n.dart';

const _muted = Color(0xFF6B7280);
const _line = Color(0xFFE6E9EF);
const _soft = Color(0xFFF4F6F9);

/// How the office's statuses look in the app. "On Leave" and "Leave" are the
/// same thing to a driver.
({String label, Color color}) statusLook(String status) => switch (status) {
  'On Trip' => (label: 'On Trip', color: kNavy),
  'On Halt' => (label: 'On Halt', color: const Color(0xFFC9A23A)),
  'On Workshop' => (label: 'Workshop', color: const Color(0xFF5B7290)),
  'Leave' || 'On Leave' => (label: 'Leave', color: const Color(0xFFD1453B)),
  'Present' => (label: 'Present', color: const Color(0xFF12805C)),
  'Absent' => (label: 'Absent', color: const Color(0xFF8E1F18)),
  _ => (label: status, color: _muted),
};

/// The summary chips, in a fixed order, merging On Leave into Leave.
List<({String label, Color color, int days})> monthSummary(AttendanceMonth m) {
  final counts = <String, int>{};
  for (final s in m.days.values) {
    final label = statusLook(s).label;
    counts[label] = (counts[label] ?? 0) + 1;
  }
  const order = ['On Trip', 'On Halt', 'Workshop', 'Leave', 'Present', 'Absent'];
  final labels = [...order.where(counts.containsKey), ...counts.keys.where((k) => !order.contains(k))];
  return [
    for (final l in labels)
      (label: l, color: statusLook(m.days.values.firstWhere((s) => statusLook(s).label == l)).color, days: counts[l]!),
  ];
}

/// Attendance: the office's marks for each day, month by month. Read-only;
/// the office marks attendance in the ERP's Driver Attendance page.
class AttendanceMonthPage extends StatefulWidget {
  const AttendanceMonthPage({super.key, required this.service, this.onLoggedOut, this.today});

  final MonthAttendanceService service;
  final VoidCallback? onLoggedOut;

  /// For tests; normally today's date.
  final DateTime? today;

  @override
  State<AttendanceMonthPage> createState() => _AttendanceMonthPageState();
}

class _AttendanceMonthPageState extends State<AttendanceMonthPage> {
  late final DateTime _today = widget.today ?? DateTime.now();
  late int _year = _today.year;
  late int _month = _today.month;
  AttendanceMonth? _data;
  String? _error;
  int? _picked; // the tapped day
  int _ask = 0; // ignores answers to months the driver has already left
  int _dir = 1; // the way the month moved: 1 = next, -1 = back (for the slide)

  /// The month's title and days slide in from the side the driver moved to,
  /// the old ones slide out the other way (user, 2026-12-20).
  Widget _slide(Object key, Widget child) => AnimatedSwitcher(
    duration: Motion.medium,
    reverseDuration: const Duration(milliseconds: 180),
    switchInCurve: Motion.curve,
    switchOutCurve: Curves.easeIn,
    layoutBuilder: (current, previous) => Stack(alignment: Alignment.topCenter, children: [...previous, ?current]),
    transitionBuilder: (c, a) {
      final incoming = c.key == ValueKey(key);
      return FadeTransition(
        opacity: a,
        child: SlideTransition(
          position: Tween(begin: Offset((incoming ? 0.12 : -0.12) * _dir, 0), end: Offset.zero).animate(a),
          child: c,
        ),
      );
    },
    child: KeyedSubtree(key: ValueKey(key), child: child),
  );

  bool get _isThisMonth => _year == _today.year && _month == _today.month;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final ask = ++_ask;
    setState(() => _error = null);
    try {
      final data = await widget.service.month(_year, _month);
      if (mounted && ask == _ask) setState(() => _data = data);
    } on MonthProblem catch (e) {
      if (e.loggedOut) {
        widget.onLoggedOut?.call();
        if (mounted) Navigator.of(context).maybePop();
        return;
      }
      if (mounted && ask == _ask) setState(() => _error = e.message);
    } catch (_) {
      if (mounted && ask == _ask) setState(() => _error = tr("Couldn't load your attendance."));
    }
  }

  void _go(int step) {
    var y = _year, m = _month + step;
    if (m == 0) {
      m = 12;
      y--;
    } else if (m == 13) {
      m = 1;
      y++;
    }
    setState(() {
      _dir = step;
      _year = y;
      _month = m;
      _data = null;
      _picked = null;
    });
    _load();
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

  @override
  Widget build(BuildContext context) {
    final data = (_data != null && _data!.year == _year && _data!.month == _month) ? _data : null;
    return Scaffold(
      backgroundColor: Colors.white,
      appBar: AppBar(
        backgroundColor: Colors.white,
        surfaceTintColor: Colors.white,
        foregroundColor: kNavy,
        title: Text(
          tr('Attendance'),
          style: TextStyle(fontSize: 18, fontWeight: FontWeight.w600, color: kNavy),
        ),
      ),
      body: RefreshIndicator(
        color: kNavy,
        onRefresh: _load,
        child: ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: const EdgeInsets.fromLTRB(16, 8, 16, 32),
          children: [
            Container(
              padding: const EdgeInsets.fromLTRB(12, 10, 12, 18),
              decoration: _cardDecoration,
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  _monthBar(),
                  const SizedBox(height: 6),
                  SmoothSize(
                    child: _slide(
                      '$_year-$_month-${data == null ? (_error == null ? 'loading' : 'error') : 'days'}',
                      data == null && _error == null
                          ? const Padding(
                              padding: EdgeInsets.symmetric(vertical: 60),
                              child: Center(child: CircularProgressIndicator(color: kNavy, strokeWidth: 2.5)),
                            )
                          : data == null
                          ? _errorBox(_error!)
                          : Column(
                              crossAxisAlignment: CrossAxisAlignment.stretch,
                              children: [
                                _summary(data),
                                const SizedBox(height: 14),
                                _grid(data),
                                // The picked day's line opens under the grid.
                                SmoothSize(
                                  child: _picked == null
                                      ? const SizedBox(width: double.infinity)
                                      : Padding(
                                          padding: const EdgeInsets.only(top: 14),
                                          child: Swap(
                                            child: KeyedSubtree(
                                              key: ValueKey(_picked),
                                              child: _dayLine(data, _picked!),
                                            ),
                                          ),
                                        ),
                                ),
                              ],
                            ),
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(height: 20),
            Text(
              tr('Something wrong? Ask the office.'),
              textAlign: TextAlign.center,
              style: TextStyle(fontSize: 13, color: _muted),
            ),
          ],
        ),
      ),
    );
  }

  Widget _monthBar() => Row(
    children: [
      IconButton(
        key: const Key('month-back'),
        onPressed: () => _go(-1),
        icon: const Icon(Icons.chevron_left),
        color: kNavy,
        tooltip: tr('Last month'),
      ),
      Expanded(
        child: _slide(
          'title-$_year-$_month',
          Text(
            '${monthLong(_month)} $_year',
            key: const Key('month-title'),
            textAlign: TextAlign.center,
            style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w700, color: kNavy),
          ),
        ),
      ),
      IconButton(
        key: const Key('month-next'),
        onPressed: _isThisMonth ? null : () => _go(1),
        icon: const Icon(Icons.chevron_right),
        color: kNavy,
        disabledColor: _line,
        tooltip: tr('Next month'),
      ),
    ],
  );

  Widget _errorBox(String message) => Padding(
    padding: const EdgeInsets.symmetric(vertical: 40),
    child: Column(
      children: [
        Text(
          message,
          textAlign: TextAlign.center,
          style: const TextStyle(fontSize: 14, color: _muted),
        ),
        TextButton(
          onPressed: _load,
          style: TextButton.styleFrom(foregroundColor: kNavy),
          child: Text(tr('Try again'), style: TextStyle(fontWeight: FontWeight.w600)),
        ),
      ],
    ),
  );

  Widget _summary(AttendanceMonth m) {
    final items = monthSummary(m);
    if (items.isEmpty) {
      return Padding(
        padding: EdgeInsets.symmetric(horizontal: 8),
        child: Text(
          tr('Nothing marked this month yet.'),
          textAlign: TextAlign.center,
          style: TextStyle(fontSize: 13.5, color: _muted),
        ),
      );
    }
    return Wrap(
      alignment: WrapAlignment.center,
      spacing: 8,
      runSpacing: 8,
      children: [
        for (final (n, i) in items.indexed)
          Reveal(
            index: n,
            offset: 8,
            scale: 0.9,
            child: Container(
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 7),
              decoration: BoxDecoration(color: _soft, borderRadius: BorderRadius.circular(20)),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Container(
                    width: 8,
                    height: 8,
                    decoration: BoxDecoration(color: i.color, shape: BoxShape.circle),
                  ),
                  const SizedBox(width: 7),
                  Text(
                    '${tr(i.label)} ${i.days}',
                    style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: kNavy),
                  ),
                ],
              ),
            ),
          ),
      ],
    );
  }

  Widget _grid(AttendanceMonth m) {
    final daysInMonth = DateTime(m.year, m.month + 1, 0).day;
    final lead = DateTime(m.year, m.month, 1).weekday - 1; // Monday first
    final cells = <Widget>[
      for (final w in const ['M', 'T', 'W', 'T', 'F', 'S', 'S'])
        Center(
          child: Text(
            w,
            style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: _muted),
          ),
        ),
      for (var i = 0; i < lead; i++) const SizedBox.shrink(),
      for (var d = 1; d <= daysInMonth; d++) _dayCell(m, d),
    ];
    return GridView.count(
      crossAxisCount: 7,
      shrinkWrap: true,
      physics: const NeverScrollableScrollPhysics(),
      mainAxisSpacing: 6,
      crossAxisSpacing: 6,
      children: cells,
    );
  }

  Widget _dayCell(AttendanceMonth m, int d) {
    final status = m.days[d];
    final look = status == null ? null : statusLook(status);
    final holiday = m.holidays.containsKey(d);
    final isToday = _isThisMonth && d == _today.day;
    final picked = _picked == d;
    return Pressable(
      scale: 0.88,
      child: InkWell(
        key: Key('day-$d'),
        borderRadius: BorderRadius.circular(12),
        onTap: () => setState(() => _picked = picked ? null : d),
        child: AnimatedContainer(
          duration: Motion.quick,
          curve: Motion.curve,
          decoration: BoxDecoration(
            color: look?.color ?? Colors.white,
            borderRadius: BorderRadius.circular(12),
            border: Border.all(
              color: picked ? kGold : (isToday ? kNavy : (look == null ? _line : look.color)),
              width: picked || isToday ? 2 : 1,
            ),
          ),
          child: Stack(
            children: [
              Center(
                child: Text(
                  '$d',
                  style: TextStyle(
                    fontSize: 14,
                    fontWeight: FontWeight.w600,
                    color: look == null ? kNavy : Colors.white,
                  ),
                ),
              ),
              if (holiday)
                Positioned(
                  top: 5,
                  right: 5,
                  child: Container(
                    width: 6,
                    height: 6,
                    decoration: BoxDecoration(color: look == null ? kGold : Colors.white, shape: BoxShape.circle),
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }

  /// "Tuesday, 3 November — On Trip" (+ the holiday's name).
  Widget _dayLine(AttendanceMonth m, int d) {
    final date = DateTime(m.year, m.month, d);
    final status = m.days[d];
    final future = date.isAfter(DateTime(_today.year, _today.month, _today.day));
    final look = status == null ? null : statusLook(status);
    final holiday = m.holidays[d];
    return Container(
      key: const Key('day-line'),
      padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
      margin: const EdgeInsets.symmetric(horizontal: 4),
      decoration: BoxDecoration(color: _soft, borderRadius: BorderRadius.circular(14)),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            '${weekdayLong(date.weekday)}, $d ${monthLong(m.month)}',
            style: const TextStyle(fontSize: 13, color: _muted),
          ),
          const SizedBox(height: 3),
          Text(
            look != null ? tr(look.label) : (future ? tr('Not yet') : tr('Not marked')),
            style: TextStyle(fontSize: 16, fontWeight: FontWeight.w700, color: look?.color ?? _muted),
          ),
          if (holiday != null) ...[
            const SizedBox(height: 3),
            Text(
              tr('Holiday: {name}', {'name': tr(holiday)}),
              style: const TextStyle(fontSize: 13, color: Color(0xFFA9831F)),
            ),
          ],
        ],
      ),
    );
  }
}
