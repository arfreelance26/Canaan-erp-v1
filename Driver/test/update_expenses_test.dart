import 'dart:convert';

import 'package:captain/trips/expense_entry_page.dart';
import 'package:captain/trips/expenses_service.dart';
import 'package:captain/trips/trip_service.dart';
import 'package:captain/trips/update_expenses_page.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

const _trip = DriverTrip(tripId: 'TRP-2926', status: 'Started', origin: 'TUTICORIN', destination: 'KOOTAMPULI');

Future<void> _pump(WidgetTester tester, ExpensesService s) async {
  tester.view.physicalSize = const Size(1080, 4400); // tall enough to build every card
  tester.view.devicePixelRatio = 3;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    MaterialApp(
      home: UpdateExpensesPage(trip: _trip, service: s),
    ),
  );
  await tester.pumpAndSettle();
}

Future<void> _type(WidgetTester tester, String digits) async {
  for (final d in digits.split('')) {
    await tester.tap(find.byKey(Key('key-$d')));
    await tester.pump();
  }
}

Future<void> _addPayment(WidgetTester tester, String kind, String digits, {bool big = false}) async {
  await tester.tap(find.byKey(Key('expense-$kind')));
  await tester.pumpAndSettle();
  await _type(tester, digits);
  await tester.tap(find.byKey(const Key('entry-add')));
  await tester.pumpAndSettle();
  await tester.tap(find.byKey(const Key('ask-yes'))); // "Add ₹X to …?"
  await tester.pumpAndSettle();
  if (big) {
    await tester.tap(find.byKey(const Key('ask-yes'))); // "Big amount … correct?"
    await tester.pumpAndSettle();
  }
}

void main() {
  test('rupees use Indian grouping', () {
    expect(rupees(950), '950');
    expect(rupees(12345), '12,345');
    expect(rupees(123456), '1,23,456');
  });

  testWidgets('seven cards; groups share a colour', (tester) async {
    await _pump(tester, DemoExpensesService());
    for (final k in expenseKinds) {
      expect(find.byKey(Key('expense-${k.key}')), findsOneWidget);
    }
    expect(expenseKinds.take(3).map((k) => k.color).toSet().length, 1);
    expect(expenseKinds.skip(4).map((k) => k.color).toSet().length, 1);
    expect(expenseKinds[3].color, isNot(expenseKinds[0].color));
  });

  testWidgets('Other Expenses: a box with Food, Accommodation, Personal; each adds to the total', (tester) async {
    final s = DemoExpensesService();
    await _pump(tester, s);
    await tester.tap(find.byKey(const Key('expense-other')));
    await tester.pumpAndSettle();
    expect(find.text('What did you pay for?'), findsOneWidget);
    expect(find.text('FOOD'), findsOneWidget);
    expect(find.text('ACCOMMODATION'), findsOneWidget);
    expect(find.text('PERSONAL'), findsOneWidget);
    // Warm colours, one each.
    expect(otherExpenseKinds.map((k) => k.color).toSet().length, 3);
    await tester.tap(find.byKey(const Key('other-cancel')));
    await tester.pumpAndSettle();
    expect(find.byType(ExpenseEntryPage), findsNothing);

    Future<void> other(String key, String digits) async {
      await tester.tap(find.byKey(const Key('expense-other')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(Key('other-$key')));
      await tester.pumpAndSettle();
      expect(find.byType(ExpenseEntryPage), findsOneWidget);
      await _type(tester, digits);
      await tester.tap(find.byKey(const Key('entry-add')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('ask-yes')));
      await tester.pumpAndSettle();
    }

    expect(find.byKey(const Key('other-line-other_food')), findsNothing); // nothing paid yet
    await other('other_food', '150');
    await other('other_stay', '600');
    await other('other_food', '25');
    // One line each under the card: name, total, its own pencil.
    expect(tester.widget<Text>(find.byKey(const Key('expense-total-other_food'))).data, '₹ 175');
    expect(tester.widget<Text>(find.byKey(const Key('expense-total-other_stay'))).data, '₹ 600');
    expect(find.byKey(const Key('other-line-other_personal')), findsNothing);
    expect(find.byKey(const Key('edit-other_food')), findsOneWidget);
    expect(find.byKey(const Key('edit-other_stay')), findsOneWidget);
    expect(find.text('2 times'), findsOneWidget); // Food was paid twice
    expect(tester.widget<Text>(find.byKey(const Key('expenses-total'))).data, '775');
    await _addPayment(tester, 'parking', '50');
    expect(tester.widget<Text>(find.byKey(const Key('expenses-total'))).data, '825');

    // Accommodation's pencil opens its one payment on the number pad.
    await tester.ensureVisible(find.byKey(const Key('edit-other_stay')));
    await tester.tap(find.byKey(const Key('edit-other_stay')));
    await tester.pumpAndSettle();
    expect(find.byType(ExpenseEntryPage), findsOneWidget);
    expect(find.text('Accommodation'), findsWidgets);
  });

  testWidgets('two payments on Parking are added up by the app', (tester) async {
    final s = DemoExpensesService();
    await _pump(tester, s);
    await _addPayment(tester, 'parking', '60');
    await _addPayment(tester, 'parking', '200');
    expect(find.byType(ExpenseEntryPage), findsNothing);
    expect(find.text('₹ 260'), findsOneWidget); // the Parking tile
    expect(tester.widget<Text>(find.byKey(const Key('expenses-total'))).data, '260'); // the panel
    expect(find.text('2 times'), findsOneWidget);
    await _addPayment(tester, 'port_pass', '300');
    expect(tester.widget<Text>(find.byKey(const Key('expenses-total'))).data, '560');
  });

  testWidgets('the keypad: big digits, backspace, no leading zero; NO keeps the amount', (tester) async {
    final s = DemoExpensesService();
    await _pump(tester, s);
    await tester.tap(find.byKey(const Key('expense-mamol')));
    await tester.pumpAndSettle();
    await _type(tester, '0125');
    expect(find.text('₹ 125'), findsOneWidget);
    await tester.tap(find.byKey(const Key('key-⌫')));
    await tester.pump();
    expect(find.text('ADD ₹12'), findsOneWidget);
    await tester.tap(find.byKey(const Key('entry-add')));
    await tester.pumpAndSettle();
    expect(find.text('Add ₹12 to Mamol?'), findsOneWidget);
    await tester.tap(find.byKey(const Key('ask-no')));
    await tester.pumpAndSettle();
    expect(find.byType(ExpenseEntryPage), findsOneWidget);
    expect((await s.load('x')).total, 0);
  });

  testWidgets('over ₹5,000 asks a second time', (tester) async {
    final s = DemoExpensesService();
    await _pump(tester, s);
    await tester.tap(find.byKey(const Key('expense-crane_operator')));
    await tester.pumpAndSettle();
    await _type(tester, '12000');
    await tester.tap(find.byKey(const Key('entry-add')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('ask-yes')));
    await tester.pumpAndSettle();
    expect(find.text('Big amount: ₹12,000'), findsOneWidget);
    await tester.tap(find.byKey(const Key('ask-no')));
    await tester.pumpAndSettle();
    expect((await s.load('x')).total, 0); // not added
    await tester.tap(find.byKey(const Key('entry-add')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('ask-yes')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('ask-yes')));
    await tester.pumpAndSettle();
    expect((await s.load('x')).totals['crane_operator'], 12000);
  });

  testWidgets('a payment can be removed from the payments list', (tester) async {
    final s = DemoExpensesService();
    await _pump(tester, s);
    await _addPayment(tester, 'parking', '60');
    await _addPayment(tester, 'parking', '2000');
    await tester.tap(find.byKey(const Key('expense-parking')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('see-payments')));
    await tester.pumpAndSettle();
    final newest = (await s.load('x')).payments.first;
    await tester.tap(find.byKey(Key('remove-${newest.id}')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('ask-yes')));
    await tester.pumpAndSettle();
    expect((await s.load('x')).totals['parking'], 60);
  });

  testWidgets('pencil with one payment: straight to the keypad with the amount', (tester) async {
    final s = DemoExpensesService();
    await _pump(tester, s);
    expect(find.byKey(const Key('edit-port_pass')), findsNothing); // nothing to edit yet
    await _addPayment(tester, 'port_pass', '200');
    await tester.tap(find.byKey(const Key('edit-port_pass')));
    await tester.pumpAndSettle();
    expect(find.byType(ExpenseEntryPage), findsOneWidget);
    expect(tester.widget<Text>(find.byKey(const Key('entry-amount'))).data, '₹ 200');
    expect(find.text('SAVE ₹200'), findsOneWidget);
    await tester.tap(find.byKey(const Key('key-⌫')));
    await tester.tap(find.byKey(const Key('key-⌫')));
    await tester.pump();
    await _type(tester, '50');
    await tester.tap(find.byKey(const Key('entry-add')));
    await tester.pumpAndSettle();
    expect(find.text('Change ₹200 to ₹250?'), findsOneWidget);
    await tester.tap(find.byKey(const Key('ask-yes')));
    await tester.pumpAndSettle();
    expect(find.byType(ExpenseEntryPage), findsNothing);
    expect(tester.widget<Text>(find.byKey(const Key('expenses-total'))).data, '250');
    expect((await s.load('x')).payments.single.edited, isTrue);
  });

  testWidgets('pencil with several payments: pick one from the list, then change it', (tester) async {
    final s = DemoExpensesService();
    await _pump(tester, s);
    await _addPayment(tester, 'parking', '60');
    await _addPayment(tester, 'parking', '200');
    await tester.tap(find.byKey(const Key('edit-parking')));
    await tester.pumpAndSettle();
    final first = (await s.load('x')).payments.last; // the ₹60 one
    await tester.tap(find.byKey(Key('change-${first.id}')));
    await tester.pumpAndSettle();
    expect(tester.widget<Text>(find.byKey(const Key('entry-amount'))).data, '₹ 60');
    await tester.tap(find.byKey(const Key('key-⌫')));
    await tester.pump();
    await _type(tester, '5');
    await tester.tap(find.byKey(const Key('entry-add')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('ask-yes')));
    await tester.pumpAndSettle();
    expect(tester.widget<Text>(find.byKey(Key('payment-amount-${first.id}'))).data, '₹ 65');
    expect((await s.load('x')).totals['parking'], 265);
  });

  testWidgets('a trip not under way: cards show totals but cannot be opened', (tester) async {
    await _pump(tester, DemoExpensesService(canAdd: false));
    expect(find.text('This trip is not under way. Expenses are shown only.'), findsOneWidget);
    await tester.tap(find.byKey(const Key('expense-parking')));
    await tester.pumpAndSettle();
    expect(find.byType(ExpenseEntryPage), findsNothing);
  });

  test('backend: POST one payment, PUT/DELETE by id, totals read back', () async {
    final sent = <http.Request>[];
    final reply = {
      'totals': {'parking': 260},
      'counts': {'parking': 2},
      'total': 260,
      'can_add': true,
      'entries': [
        {'id': 7, 'kind': 'parking', 'amount': 200, 'created_at': '2026-12-15T06:00:00+00:00', 'can_remove': true},
      ],
    };
    final client = MockClient((r) async {
      sent.add(r);
      return http.Response(jsonEncode(reply), 200, headers: {'content-type': 'application/json'});
    });
    final svc = BackendExpensesService(token: 't', client: client, baseUrl: 'http://x');
    final r = await svc.add('TRP-2926', 'parking', 200);
    expect(sent.last.method, 'POST');
    expect(sent.last.url.path, '/driver-app/trips/TRP-2926/expenses');
    expect(jsonDecode(sent.last.body), {'kind': 'parking', 'amount': 200});
    expect(r.totals['parking'], 260);
    expect(r.payments.single.canChange, isTrue);
    await svc.change('TRP-2926', 7, 150);
    expect(sent.last.method, 'PUT');
    expect(sent.last.url.path, '/driver-app/trips/TRP-2926/expenses/7');
    expect(jsonDecode(sent.last.body), {'amount': 150});
    await svc.remove('TRP-2926', 7);
    expect(sent.last.method, 'DELETE');
    expect(sent.last.url.path, '/driver-app/trips/TRP-2926/expenses/7');
  });
}
