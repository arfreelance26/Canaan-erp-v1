import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:http/http.dart' as http;

import '../config.dart';
import 'trip_service.dart';
import '../l10n.dart';

/// One expense the driver can pay on a trip. The keys match the server
/// (trip_driver_expense_entries).
class ExpenseKind {
  const ExpenseKind(this.key, this.name, this.icon, this.color);

  final String key;
  final String name;
  final IconData icon;

  /// Expenses of one group share a colour (no group headings: user, 2026-12-15).
  final Color color;
}

// Soft, low-contrast group colours (user: "soothing", 2026-12-15).
const _teal = Color(0xFF3D8F8B);
const _amber = Color(0xFFC0803F);
const _purple = Color(0xFF7E6CC0);

const expenseKinds = [
  ExpenseKind('port_pass', 'Port Pass', Icons.confirmation_number_outlined, _teal),
  ExpenseKind('weight_sheet', 'Weight Sheet', Icons.scale_outlined, _teal),
  ExpenseKind('mamol', 'Mamol', Icons.payments_outlined, _teal),
  ExpenseKind('traffic_rto', 'Traffic, RTO / Police', Icons.local_police_outlined, _amber),
  ExpenseKind('lift_on_off', 'Lift On / Off', Icons.swap_vert_rounded, _purple),
  ExpenseKind('crane_operator', 'Crane Operator', Icons.precision_manufacturing_outlined, _purple),
  ExpenseKind('parking', 'Parking', Icons.local_parking_rounded, _purple),
];

/// Other Expenses (user, 2026-12-21): payments that fit none of the seven,
/// picked from a small box under one "Other Expenses" card. Warm colours. All
/// three go to the Trip Sheet's "Other Expenses" in the ERP.
const otherExpenseKinds = [
  ExpenseKind('other_food', 'Food', Icons.restaurant_rounded, Color(0xFFD9772F)),
  ExpenseKind('other_stay', 'Accommodation', Icons.hotel_rounded, Color(0xFFC0503A)),
  ExpenseKind('other_personal', 'Personal', Icons.person_rounded, Color(0xFFB8576F)),
];

/// The "Other Expenses" card's own colour (a warm orange, between the three).
const otherExpensesColor = Color(0xFFC9652F);

ExpenseKind expenseKind(String key) => [...expenseKinds, ...otherExpenseKinds].firstWhere((k) => k.key == key);

/// Most one payment may be (whole rupees); the server checks too.
const expenseMax = 100000;

/// Above this, the app asks a second time (user, 2026-12-15).
const expenseBig = 5000;

/// One payment the driver recorded.
class ExpensePayment {
  const ExpensePayment({
    required this.id,
    required this.kind,
    required this.amount,
    required this.at,
    this.canChange = false,
    this.edited = false,
  });

  final int id;
  final String kind;
  final int amount;
  final DateTime at;

  /// Can be changed or removed: the trip is Started (user, 2026-12-15).
  final bool canChange;

  /// The amount was changed after adding (the old one is kept on the server).
  final bool edited;
}

/// A trip's payments, added up per expense by the server.
class TripExpenses {
  const TripExpenses({this.totals = const {}, this.counts = const {}, this.payments = const [], this.canAdd = false});

  final Map<String, int> totals;
  final Map<String, int> counts;
  final List<ExpensePayment> payments; // newest first
  final bool canAdd;

  int get total => totals.values.fold(0, (a, b) => a + b);

  factory TripExpenses.fromJson(Map<String, dynamic> j) => TripExpenses(
    totals: {for (final e in (j['totals'] as Map<String, dynamic>).entries) e.key: (e.value as num).toInt()},
    counts: {for (final e in (j['counts'] as Map<String, dynamic>).entries) e.key: (e.value as num).toInt()},
    canAdd: j['can_add'] as bool? ?? false,
    payments: [
      for (final e in j['entries'] as List)
        ExpensePayment(
          id: e['id'] as int,
          kind: e['kind'] as String,
          amount: (e['amount'] as num).toInt(),
          at: DateTime.parse(e['created_at'] as String).toLocal(),
          canChange: e['can_remove'] as bool? ?? false,
          edited: e['edited'] as bool? ?? false,
        ),
    ],
  );
}

abstract class ExpensesService {
  Future<TripExpenses> load(String tripId);
  Future<TripExpenses> add(String tripId, String kind, int amount);
  Future<TripExpenses> change(String tripId, int paymentId, int amount);
  Future<TripExpenses> remove(String tripId, int paymentId);
}

class BackendExpensesService implements ExpensesService {
  BackendExpensesService({required this.token, http.Client? client, String? baseUrl})
    : _client = client ?? http.Client(),
      _base = (baseUrl ?? kApiBaseUrl).replaceAll(RegExp(r'/+$'), '');

  final String token;
  final http.Client _client;
  final String _base;

  String _url(String tripId) => '$_base/driver-app/trips/${Uri.encodeComponent(tripId)}/expenses';

  Map<String, String> get _auth => {'Authorization': 'Bearer $token'};

  Future<TripExpenses> _send(Future<http.Response> Function() call, String failure) async {
    final http.Response res;
    try {
      res = await call().timeout(const Duration(seconds: 20));
    } on TimeoutException {
      throw TripProblem(tr('The server is taking too long. Please try again.'));
    } on Exception {
      throw TripProblem(tr("Can't reach the server. Check your internet and try again."));
    }
    if (res.statusCode == 401) throw TripProblem(tr('Please log in again.'), loggedOut: true);
    if (res.statusCode != 200) {
      String? detail;
      try {
        final d = (jsonDecode(res.body) as Map<String, dynamic>)['detail'];
        if (d is String) detail = trServer(d);
      } catch (_) {}
      throw TripProblem(detail ?? '$failure (${res.statusCode}).');
    }
    return TripExpenses.fromJson(jsonDecode(res.body) as Map<String, dynamic>);
  }

  @override
  Future<TripExpenses> load(String tripId) =>
      _send(() => _client.get(Uri.parse(_url(tripId)), headers: _auth), "Couldn't load the expenses");

  @override
  Future<TripExpenses> add(String tripId, String kind, int amount) => _send(
    () => _client.post(
      Uri.parse(_url(tripId)),
      headers: {..._auth, 'Content-Type': 'application/json'},
      body: jsonEncode({'kind': kind, 'amount': amount}),
    ),
    tr("Couldn't add the payment"),
  );

  @override
  Future<TripExpenses> change(String tripId, int paymentId, int amount) => _send(
    () => _client.put(
      Uri.parse('${_url(tripId)}/$paymentId'),
      headers: {..._auth, 'Content-Type': 'application/json'},
      body: jsonEncode({'amount': amount}),
    ),
    tr("Couldn't change the payment"),
  );

  @override
  Future<TripExpenses> remove(String tripId, int paymentId) => _send(
    () => _client.delete(Uri.parse('${_url(tripId)}/$paymentId'), headers: _auth),
    tr("Couldn't remove the payment"),
  );
}

/// Demo mode and tests: kept in memory, added up here.
class DemoExpensesService implements ExpensesService {
  DemoExpensesService({this.canAdd = true});

  final bool canAdd;
  final _payments = <ExpensePayment>[];
  var _next = 1;

  TripExpenses _summary() {
    final totals = <String, int>{};
    final counts = <String, int>{};
    for (final p in _payments) {
      totals[p.kind] = (totals[p.kind] ?? 0) + p.amount;
      counts[p.kind] = (counts[p.kind] ?? 0) + 1;
    }
    return TripExpenses(
      totals: totals,
      counts: counts,
      canAdd: canAdd,
      payments: [
        for (final p in _payments.reversed)
          ExpensePayment(id: p.id, kind: p.kind, amount: p.amount, at: p.at, canChange: canAdd, edited: p.edited),
      ],
    );
  }

  @override
  Future<TripExpenses> load(String tripId) async => _summary();

  @override
  Future<TripExpenses> add(String tripId, String kind, int amount) async {
    _payments.add(ExpensePayment(id: _next++, kind: kind, amount: amount, at: DateTime.now()));
    return _summary();
  }

  @override
  Future<TripExpenses> change(String tripId, int paymentId, int amount) async {
    final i = _payments.indexWhere((p) => p.id == paymentId);
    final p = _payments[i];
    _payments[i] = ExpensePayment(id: p.id, kind: p.kind, amount: amount, at: p.at, edited: true);
    return _summary();
  }

  @override
  Future<TripExpenses> remove(String tripId, int paymentId) async {
    _payments.removeWhere((p) => p.id == paymentId);
    return _summary();
  }
}
