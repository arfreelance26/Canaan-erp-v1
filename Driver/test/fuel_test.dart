import 'dart:io';
import 'dart:convert';

import 'package:captain/fuel/fill_diesel_page.dart';
import 'package:captain/fuel/fuel_service.dart';
import 'package:captain/fuel/fuel_tab.dart';
import 'package:captain/trips/trip_service.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

class _Fuel implements FuelService {
  _Fuel({this.failWith});

  final String? failWith;
  final fillsShown = <FuelFill>[];
  final sent = <Map<String, Object>>[];

  @override
  Future<FuelTrucks> trucks() async => FuelTrucks(
    trucks: [
      FuelTruck(
        id: 1,
        number: 'TN69AP3350',
        lastKm: 125000,
        lastFillKm: 124700,
        lastFillDate: DateTime(2026, 12, 12),
        avgKmpl: 3.4,
        rate: 81.5,
        rateFrom: 'maker:BHARAT BENZ',
      ),
      FuelTruck(id: 2, number: 'TN69BK1234', lastKm: 500000, rate: 88, rateFrom: 'last'),
      FuelTruck(id: 3, number: 'TN72CC9999'),
    ],
    ownTruckId: 1,
  );

  @override
  Future<List<FuelFill>> fills() async => List.of(fillsShown);

  @override
  Future<FuelFill> addFill({
    required int truckId,
    required int km,
    required double litres,
    required double amount,
    required double rate,
    required String odometerPhoto,
    required String pumpPhoto,
    required String billPhoto,
  }) async {
    if (failWith != null) throw TripProblem(failWith!);
    sent.add({
      'truck': truckId,
      'km': km,
      'litres': litres,
      'amount': amount,
      'rate': rate,
      'photos': [odometerPhoto, pumpPhoto, billPhoto],
    });
    final fill = FuelFill(
      id: 9,
      truckNumber: 'TN69AP3350',
      odometer: km,
      litres: litres,
      amount: amount,
      sentAt: DateTime(2026, 12, 19, 19, 4),
      status: 'Sent',
    );
    fillsShown.insert(0, fill);
    return fill;
  }
}

Future<void> _pumpTab(WidgetTester tester, _Fuel fuel, {Fluid fluid = Fluid.diesel}) async {
  tester.view.physicalSize = const Size(1080, 2340);
  tester.view.devicePixelRatio = 3;
  addTearDown(tester.view.reset);
  var shot = 0;
  await tester.pumpWidget(
    MaterialApp(
      home: Scaffold(
        body: FuelTab(service: fuel, fluid: fluid, takePhoto: () async => '/no/such/photo-${shot++}.jpg'),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

Future<void> _photos(WidgetTester tester) async {
  await tester.drag(_page, const Offset(0, 4000)); // from the top
  await tester.pumpAndSettle();
  for (final name in ['odometer', 'pump', 'bill']) {
    await tester.scrollUntilVisible(find.byKey(Key('$name-photo')), 200, scrollable: _page);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(Key('$name-photo')));
    await tester.pumpAndSettle();
  }
}

/// The Fill Diesel page's own scroll area (text boxes have their own too).
final _page = find.descendant(of: find.byKey(const Key('fuel-page')), matching: find.byType(Scrollable)).first;

/// Presses SEND, then waits long enough for the plane and the page to finish,
/// but not so long that a red note has crumpled away.
Future<void> _send(WidgetTester tester) async {
  await tester.tap(find.byKey(const Key('fuel-send')));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 900));
  await tester.pump(const Duration(milliseconds: 500));
}

String _error(WidgetTester tester) => tester.widget<Text>(find.byKey(const Key('fuel-error'))).data!;

void main() {
  test('litres: numbers up to 2 decimals, more than 0, not silly', () {
    expect(parseLitres(''), isNull);
    expect(parseLitres('210'), 210);
    expect(parseLitres('210.5'), 210.5);
    expect(() => parseLitres('2.1.0'), throwsFormatException);
    expect(() => parseLitres('210.555'), throwsFormatException);
    expect(() => parseLitres('0'), throwsFormatException);
    expect(() => parseLitres('1500'), throwsFormatException);
    expect(litresText(210), '210');
    expect(litresText(210.5), '210.5');
    expect(litresText(210.25), '210.25');
  });

  test('expected litres: km since the last fill at the usual km per litre', () {
    final t = FuelTruck(id: 1, number: 'X', lastFillKm: 1000, avgKmpl: 4);
    expect(expectedLitres(t, 1400), 100);
    expect(expectedLitres(t, 900), isNull); // below the last fill
    expect(expectedLitres(t, null), isNull);
    expect(expectedLitres(const FuelTruck(id: 2, number: 'Y', lastFillKm: 1000), 1400), isNull); // no average yet
    expect(expectedLitres(t, 9000), isNull); // past a tank: likely a typo
  });

  test('rate: rupees a litre up to 2 decimals, more than 0, not silly', () {
    expect(parseRate(''), isNull);
    expect(parseRate('92.5'), 92.5);
    expect(() => parseRate('92.555'), throwsFormatException);
    expect(() => parseRate('0'), throwsFormatException);
    expect(() => parseRate('900'), throwsFormatException);
  });

  test('bill amount: rupees up to 2 decimals, more than 0, not silly', () {
    expect(parseAmount(''), isNull);
    expect(parseAmount('19500'), 19500);
    expect(parseAmount('19471.25'), 19471.25);
    expect(() => parseAmount('19.471.25'), throwsFormatException);
    expect(() => parseAmount('100.555'), throwsFormatException);
    expect(() => parseAmount('0'), throwsFormatException);
    expect(() => parseAmount('400000'), throwsFormatException);
  });

  testWidgets('the Fuel tab: a big Fill Diesel button and the fills sent, with what the office did', (tester) async {
    final fuel = _Fuel()
      ..fillsShown.addAll([
        FuelFill(
          id: 2,
          truckNumber: 'TN69AP3350',
          odometer: 125300,
          litres: 210.5,
          amount: 19471.25,
          sentAt: DateTime(2026, 12, 19, 7, 4),
          status: 'Added',
          trip: 'TRP-2926',
          mileage: 3.42,
          edited: true,
        ),
        FuelFill(
          id: 1,
          truckNumber: 'TN69BK1234',
          odometer: 500100,
          litres: 50,
          sentAt: DateTime(2026, 12, 18, 18, 30),
          status: 'Not used',
        ),
      ]);
    await _pumpTab(tester, fuel);
    expect(find.text('FILL DIESEL'), findsOneWidget);
    expect(find.text('In Fuel History'), findsOneWidget);
    expect(find.text('Not used'), findsOneWidget);
    expect(find.text('1,25,300 km'), findsOneWidget);
    expect(find.text('210.5 L'), findsOneWidget);
    expect(find.text('3.42 km/L'), findsOneWidget);
    expect(find.text('₹19,471.25'), findsOneWidget);
    expect(find.text('19 Dec, 7:04 AM  ·  TRP-2926'), findsOneWidget);
    expect(find.text('18 Dec, 6:30 PM'), findsOneWidget);
    // The office corrected fill 2 only.
    expect(find.byKey(const Key('fill-edited-2')), findsOneWidget);
    expect(find.text('Edited by office'), findsOneWidget);
  });

  testWidgets('Fill Diesel: own truck picked, three photos, km and litres, then it goes to the office', (tester) async {
    final fuel = _Fuel();
    await _pumpTab(tester, fuel);
    expect(find.text('No diesel fills sent yet.'), findsOneWidget);
    await tester.tap(find.byKey(const Key('fill-diesel')));
    await tester.pumpAndSettle();
    expect(find.text('TN69AP3350'), findsOneWidget); // the driver's own truck
    // The truck's last diesel fill, with its day.
    expect(find.text('Last diesel fill: 1,24,700 km (12 Dec)', findRichText: true), findsOneWidget);
    // Checked against that fill, and not while the km is still being typed.
    await _type(tester, 'fuel-km', '12');
    expect(find.byKey(const Key('fuel-km-hint')), findsNothing);
    await _type(tester, 'fuel-km', '124000');
    expect(find.text('This is less than the last diesel fill (1,24,700 km). Look at the meter again.'), findsOneWidget);
    await _type(tester, 'fuel-km', '124900'); // above the fill, below the truck's 1,25,000
    expect(find.byKey(const Key('fuel-km-hint')), findsNothing);
    expect(find.text('Distance since last fill: 200 km', findRichText: true), findsOneWidget);
    await _type(tester, 'fuel-km', '');

    // Each missing piece is asked for, in order: the rate first.
    await _send(tester);
    expect(_error(tester), 'Type the diesel rate per litre.');
    await _type(tester, 'fuel-rate-box', '900');
    await _send(tester);
    expect(_error(tester), 'That rate is too high. Check the number.');
    await _type(tester, 'fuel-rate-box', '92.50');
    await _send(tester);
    expect(_error(tester), 'Take a photo of the odometer.');
    await _photos(tester);
    await _send(tester);
    expect(_error(tester), 'Type the km shown on the meter.');
    await _type(tester, 'fuel-km', '125300');
    // 600 km since the last fill at the truck's usual 3.4 km/L.
    final expectedLitres = find.text('Expected: about 176 litres (600 km at 3.4 km/L)', findRichText: true);
    await tester.scrollUntilVisible(expectedLitres, 200, scrollable: _page);
    expect(expectedLitres, findsOneWidget);
    await _send(tester);
    expect(_error(tester), 'Type the litres shown on the pump.');
    // The keypad takes no third decimal.
    await _type(tester, 'fuel-litres', '210.555');
    expect(find.text('210.55'), findsOneWidget);
    await _type(tester, 'fuel-litres', '210.5');
    await _send(tester);
    expect(_error(tester), 'Type the rupees shown on the bill.');
    // The amount to expect shows before it's typed: rate × litres.
    final expectedAmount = find.text('Expected: ₹19,471.25 (₹92.50 × 210.5 L)', findRichText: true);
    await tester.scrollUntilVisible(expectedAmount, 200, scrollable: _page);
    expect(expectedAmount, findsOneWidget);
    await _amount(tester, '19471.25');
    // Matches the bill: no warning; far off: a red line under the expected amount.
    const mismatch = 'This does not match the bill amount. Check the rate, litres and amount.';
    expect(find.text(mismatch), findsNothing);
    await _amount(tester, '19000');
    expect(find.text(mismatch), findsOneWidget);
    await _amount(tester, '19471.25');
    await _send(tester);

    expect(fuel.sent.single['truck'], 1);
    expect(fuel.sent.single['km'], 125300);
    expect(fuel.sent.single['litres'], 210.5);
    expect(fuel.sent.single['amount'], 19471.25);
    expect(fuel.sent.single['rate'], 92.5);
    expect((fuel.sent.single['photos'] as List).length, 3);
    // Back on the tab, with the new fill on top.
    expect(find.byKey(const Key('fill-diesel')), findsOneWidget);
    expect(find.text('Sent to office'), findsOneWidget);
    await tester.pump(const Duration(seconds: 5)); // the pill goes away
  });

  testWidgets('our keypad: no phone keyboard, NEXT goes rate → km → litres → amount, DONE closes', (tester) async {
    final fuel = _Fuel();
    await _pumpTab(tester, fuel);
    await tester.tap(find.byKey(const Key('fill-diesel')));
    await tester.pumpAndSettle();
    expect(find.byType(TextField), findsNothing);
    // The red note pops up, then crumples and falls away by itself.
    await _send(tester);
    expect(_error(tester), 'Type the diesel rate per litre.');
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('fuel-error')), findsNothing);
    await _openBox(tester, 'fuel-rate-box');
    expect(find.byKey(const Key('fuel-keypad')), findsOneWidget);
    expect(find.byKey(const Key('fuel-send')), findsNothing); // the keypad sits where SEND is
    await _keys(tester, '.5');
    expect(find.text('0.5'), findsOneWidget); // a point first becomes 0.
    await tester.tap(find.byKey(const Key('fkey-next')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('fkey-.')), findsNothing); // whole km: no point key
    await _keys(tester, '125300');
    await tester.tap(find.byKey(const Key('fkey-next')));
    await tester.pumpAndSettle();
    await _keys(tester, '200');
    await tester.tap(find.byKey(const Key('fkey-next')));
    await tester.pumpAndSettle();
    expect(find.text('DONE'), findsOneWidget); // the amount is the last box
    await _keys(tester, '100');
    await tester.tap(find.byKey(const Key('fkey-next')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('fuel-keypad')), findsNothing);
    expect(find.byKey(const Key('fuel-send')), findsOneWidget);
    await tester.drag(_page, const Offset(0, 4000));
    await tester.pumpAndSettle();
    for (final t in ['0.5', '125300', '200', '100']) {
      await tester.scrollUntilVisible(find.text(t), 200, scrollable: _page);
      expect(find.text(t), findsOneWidget);
    }
  });

  testWidgets('NEXT scrolls each box into view, even past the tall photos', (tester) async {
    await _pumpTab(tester, _Fuel());
    await tester.tap(find.byKey(const Key('fill-diesel')));
    await tester.pumpAndSettle();
    await _photos(tester);
    await _openBox(tester, 'fuel-rate-box');
    final view = tester.getRect(find.byKey(const Key('fuel-page')));
    for (final key in ['fuel-km', 'fuel-litres', 'fuel-amount']) {
      await tester.tap(find.byKey(const Key('fkey-next')));
      await tester.pumpAndSettle();
      final box = tester.getRect(find.byKey(Key(key)));
      expect(box.top >= view.top && box.bottom <= view.bottom, isTrue, reason: '$key should be on screen');
    }
  });

  testWidgets('another truck from the search; a km below its last reading asks first', (tester) async {
    final fuel = _Fuel();
    await _pumpTab(tester, fuel);
    await tester.tap(find.byKey(const Key('fill-diesel')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('fuel-truck')));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const Key('truck-search')), 'bk 12');
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('truck-1')), findsNothing);
    await tester.tap(find.byKey(const Key('truck-2')));
    await tester.pumpAndSettle();
    expect(find.text('TN69BK1234'), findsOneWidget);
    // Never filled here yet: its last known reading instead.
    expect(find.text("Truck's last reading: 5,00,000 km.", findRichText: true), findsOneWidget);

    await _type(tester, 'fuel-rate-box', '92.50');
    await _photos(tester);
    await _type(tester, 'fuel-km', '499000');
    await tester.pump();
    expect(find.byKey(const Key('fuel-km-hint')), findsOneWidget);
    await _type(tester, 'fuel-litres', '100');
    await _amount(tester, '9250');
    await _send(tester);
    expect(find.text('Is 4,99,000 km correct?'), findsOneWidget);
    await tester.tap(find.byKey(const Key('km-change')));
    await tester.pumpAndSettle();
    expect(fuel.sent, isEmpty);
    await _send(tester);
    await tester.tap(find.byKey(const Key('km-correct')));
    await tester.pumpAndSettle();
    expect(fuel.sent.single['truck'], 2);
    await tester.pump(const Duration(seconds: 5));
  });

  testWidgets("the server's no is shown and nothing is lost", (tester) async {
    final fuel = _Fuel(failWith: 'This fill was already sent.');
    await _pumpTab(tester, fuel);
    await tester.tap(find.byKey(const Key('fill-diesel')));
    await tester.pumpAndSettle();
    await _type(tester, 'fuel-rate-box', '92.50');
    await _photos(tester);
    await _type(tester, 'fuel-km', '125300');
    await _type(tester, 'fuel-litres', '200');
    await _amount(tester, '18500');
    await _send(tester);
    expect(_error(tester), 'This fill was already sent.');
    expect(find.byKey(const Key('fuel-send')), findsOneWidget); // still on the page
  });

  testWidgets('the AdBlue tab: the same flow, in AdBlue words, with no expected litres', (tester) async {
    final fuel = _Fuel();
    await _pumpTab(tester, fuel, fluid: Fluid.adblue);
    expect(find.text('No AdBlue fills sent yet.'), findsOneWidget);
    expect(find.text('FILL ADBLUE'), findsOneWidget);
    await tester.tap(find.byKey(const Key('fill-adblue')));
    await tester.pumpAndSettle();
    expect(find.text('Fill AdBlue'), findsOneWidget);
    expect(find.text('ADBLUE RATE PER LITRE'), findsOneWidget);
    expect(find.text('Last AdBlue fill: 1,24,700 km (12 Dec)', findRichText: true), findsOneWidget);
    await _type(tester, 'fuel-km', '124000');
    expect(find.text('This is less than the last AdBlue fill (1,24,700 km). Look at the meter again.'), findsOneWidget);
    // A truck never given AdBlue says so, not the truck's last reading.
    await _type(tester, 'fuel-km', '');
    await tester.drag(_page, const Offset(0, 4000));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('fuel-truck')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('truck-2')));
    await tester.pumpAndSettle();
    expect(find.text('No AdBlue fill recorded for this truck yet.'), findsOneWidget);
    // Another truck with no manufacturer rate: its last AdBlue price.
    expect(find.text('88.00'), findsOneWidget);
    expect(find.text("From this truck's last AdBlue fill. Change it if you paid a different rate."), findsOneWidget);
    expect(find.textContaining("Truck's last reading", findRichText: true), findsNothing);
    await tester.tap(find.byKey(const Key('fuel-truck')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('truck-1')));
    await tester.pumpAndSettle();

    await _type(tester, 'fuel-km', '');
    await tester.drag(_page, const Offset(0, 4000)); // back to the rate box at the top
    await tester.pumpAndSettle();
    // The rate is filled in from the manufacturer, and can be changed.
    expect(find.text('81.50'), findsOneWidget);
    expect(find.text("From BHARAT BENZ's AdBlue rate. Change it if you paid a different rate."), findsOneWidget);
    await _type(tester, 'fuel-rate-box', '');
    await _send(tester);
    expect(_error(tester), 'Type the AdBlue rate per litre.');
    expect(find.byKey(const Key('fuel-rate-note')), findsNothing);
    await _type(tester, 'fuel-rate-box', '90');
    await _photos(tester);
    await tester.scrollUntilVisible(find.text('2. ADBLUE PUMP OR CANS'), -200, scrollable: _page);
    expect(find.text('2. ADBLUE PUMP OR CANS'), findsOneWidget);
    await _type(tester, 'fuel-km', '125300');
    await _send(tester);
    expect(_error(tester), 'Type the litres of AdBlue filled.');
    // The truck has a diesel km per litre, but AdBlue shows no expected litres.
    expect(find.textContaining('Expected: about', findRichText: true), findsNothing);
    await _type(tester, 'fuel-litres', '20');
    await _amount(tester, '1800');
    await _send(tester);
    expect(fuel.sent.single['litres'], 20.0);
    expect(fuel.sent.single['rate'], 90.0);
    expect(find.byKey(const Key('fill-adblue')), findsOneWidget);
    await tester.pump(const Duration(seconds: 5)); // the pill goes away
  });

  test('the AdBlue service uses the AdBlue routes', () async {
    final seen = <String>[];
    final client = MockClient.streaming((req, body) async {
      seen.add('${req.method} ${req.url.path}');
      final json = req.url.path.endsWith('/trucks') ? {'trucks': [], 'own_truck_id': null} : {'fills': []};
      return http.StreamedResponse(Stream.value(utf8.encode(jsonEncode(json))), 200);
    });
    final svc = BackendFuelService(token: 't', fluid: Fluid.adblue, client: client, baseUrl: 'http://x');
    await svc.trucks();
    await svc.fills();
    expect(seen, ['GET /driver-app/adblue/trucks', 'GET /driver-app/adblue']);
  });

  test('the backend service sends the km, litres and three photos, and reads the list', () async {
    final seen = <http.BaseRequest>[];
    final client = MockClient.streaming((req, body) async {
      seen.add(req);
      if (req.method == 'GET' && req.url.path.endsWith('/fuel/trucks')) {
        return http.StreamedResponse(
          Stream.value(
            utf8.encode(
              jsonEncode({
                'trucks': [
                  {'id': 4, 'number': 'TN69AP3350', 'last_km': 1044675},
                ],
                'own_truck_id': 4,
              }),
            ),
          ),
          200,
        );
      }
      if (req.method == 'GET') {
        return http.StreamedResponse(Stream.value(utf8.encode(jsonEncode({'fills': []}))), 200);
      }
      final text = utf8.decode(await body.toBytes(), allowMalformed: true);
      expect(text, contains('name="truck_id"\r\n\r\n4'));
      expect(text, contains('name="km"\r\n\r\n1044900'));
      expect(text, contains('name="litres"\r\n\r\n210.5'));
      expect(text, contains('name="amount"\r\n\r\n19471.25'));
      expect(text, contains('name="rate"\r\n\r\n92.5'));
      for (final f in ['odometer_photo', 'pump_photo', 'bill_photo']) {
        expect(text, contains('name="$f"'));
      }
      return http.StreamedResponse(
        Stream.value(
          utf8.encode(
            jsonEncode({
              'id': 7,
              'truck_id': 4,
              'truck_number': 'TN69AP3350',
              'odometer': 1044900,
              'litres': 210.5,
              'trip': null,
              'sent_at': '2026-12-19T13:34:00+00:00',
              'status': 'Sent',
            }),
          ),
        ),
        201,
      );
    });
    final svc = BackendFuelService(token: 't', client: client, baseUrl: 'http://x');
    final trucks = await svc.trucks();
    expect((trucks.ownTruckId, trucks.trucks.single.lastKm), (4, 1044675));
    expect(await svc.fills(), isEmpty);
    final file = await _tempPhoto();
    final fill = await svc.addFill(
      truckId: 4,
      km: 1044900,
      litres: 210.5,
      amount: 19471.25,
      rate: 92.5,
      odometerPhoto: file,
      pumpPhoto: file,
      billPhoto: file,
    );
    expect((fill.id, fill.status), (7, 'Sent'));
    expect(seen.map((r) => '${r.method} ${r.url.path}'), [
      'GET /driver-app/fuel/trucks',
      'GET /driver-app/fuel',
      'POST /driver-app/fuel',
    ]);
  });
}

Future<void> _amount(WidgetTester tester, String rupees) => _type(tester, 'fuel-amount', rupees);

/// Scrolls the box into view (the page is long), taps it, clears it and types
/// [text] on the app's keypad, then closes the keypad with Back.
Future<void> _type(WidgetTester tester, String key, String text) async {
  await _openBox(tester, key);
  for (var i = 0; i < 12; i++) {
    await tester.tap(find.byKey(const Key('fkey-⌫')));
  }
  await _keys(tester, text);
  await tester.pageBack(); // Back closes the keypad, not the page
  await tester.pumpAndSettle();
}

Future<void> _openBox(WidgetTester tester, String key) async {
  final box = find.byKey(Key(key));
  // Back to the top first: scrollUntilVisible only scrolls down.
  await tester.drag(_page, const Offset(0, 4000));
  await tester.pumpAndSettle();
  await tester.scrollUntilVisible(box, 200, scrollable: _page);
  await tester.pumpAndSettle();
  await tester.tap(box);
  await tester.pumpAndSettle();
}

Future<void> _keys(WidgetTester tester, String text) async {
  for (final ch in text.split('')) {
    await tester.tap(find.byKey(Key('fkey-$ch')));
  }
  await tester.pump();
}

Future<String> _tempPhoto() async {
  final dir = await Directory.systemTemp.createTemp('fuel_test');
  final f = File('${dir.path}/p.jpg')..writeAsBytesSync([0xff, 0xd8, 0xff, 0xd9]);
  addTearDown(() => dir.deleteSync(recursive: true));
  return f.path;
}
