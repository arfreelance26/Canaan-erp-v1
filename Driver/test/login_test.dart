import 'dart:convert';

import 'package:captain/attendance/month_service.dart';
import 'package:captain/auth/auth_service.dart';
import 'package:captain/auth/login_page.dart';
import 'package:captain/l10n.dart';
import 'package:captain/main.dart';
import 'package:captain/documents/documents_service.dart';
import 'package:captain/services.dart';
import 'package:captain/trips/expenses_service.dart';
import 'package:captain/trips/odometer_store.dart';
import 'package:captain/trips/trip_service.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

const _driverJson = {'id': 7, 'driver_id': 'CGI-D007', 'name': 'Ravi Kumar', 'phone': '9876543210'};

/// A fake ERP backend: one driver, phone 9876543210, password "secret".
MockClient fakeServer({List<String>? calls, int meStatus = 200}) => MockClient((req) async {
  calls?.add('${req.method} ${req.url.path}');
  switch (req.url.path) {
    case '/driver-app/login':
      final body = jsonDecode(req.body) as Map<String, dynamic>;
      if (body['phone'] == '9876543210' && body['password'] == 'secret') {
        return http.Response(jsonEncode({'access_token': 'tok-1', 'driver': _driverJson}), 200);
      }
      return http.Response(jsonEncode({'detail': 'Wrong phone number or password'}), 401);
    case '/driver-app/me':
      return http.Response(jsonEncode(_driverJson), meStatus);
    case '/driver-app/refresh':
      return http.Response(jsonEncode({'access_token': 'tok-2'}), 200);
    case '/driver-app/logout':
      return http.Response('', 204);
  }
  return http.Response('', 404);
});

void main() {
  test('phone numbers are read the way people type them', () {
    expect(phoneKey('98765 43210'), '9876543210');
    expect(phoneKey('+91 98765-43210'), '9876543210');
    expect(phoneKey('09876543210'), '9876543210');
    expect(phoneKey('98765'), isNull);
  });

  group('BackendAuthService', () {
    test('logs in, keeps the login, and sends the phone number as 10 digits', () async {
      final store = MemorySessionStore();
      final auth = BackendAuthService(client: fakeServer(), store: store, baseUrl: 'http://erp.test/');
      final session = await auth.login('9876543210', 'secret');
      expect(session.driver.name, 'Ravi Kumar');
      expect(session.driver.driverId, 'CGI-D007');
      expect(store.session?.token, 'tok-1');
    });

    test('a wrong password shows the server message and keeps nothing', () async {
      final store = MemorySessionStore();
      final auth = BackendAuthService(client: fakeServer(), store: store, baseUrl: 'http://erp.test');
      await expectLater(
        auth.login('9876543210', 'nope'),
        throwsA(isA<AuthProblem>().having((e) => e.message, 'message', 'Wrong phone number or password')),
      );
      expect(store.session, isNull);
    });

    test('no network gives a plain message', () async {
      final auth = BackendAuthService(
        client: MockClient((_) async => throw http.ClientException('down')),
        store: MemorySessionStore(),
        baseUrl: 'http://erp.test',
      );
      await expectLater(
        auth.login('9876543210', 'secret'),
        throwsA(isA<AuthProblem>().having((e) => e.message, 'message', contains("Can't reach the server"))),
      );
    });

    test('a saved login is checked and renewed on start-up', () async {
      final calls = <String>[];
      final store = MemorySessionStore()
        ..session = DriverSession(token: 'tok-1', driver: DriverProfile.fromJson(_driverJson));
      final auth = BackendAuthService(
        client: fakeServer(calls: calls),
        store: store,
        baseUrl: 'http://erp.test',
      );
      final session = await auth.restore();
      expect(session?.token, 'tok-2');
      expect(store.session?.token, 'tok-2');
      expect(calls, ['GET /driver-app/me', 'POST /driver-app/refresh']);
    });

    test('a login ended by the office (401) goes back to the login page', () async {
      final store = MemorySessionStore()
        ..session = DriverSession(token: 'tok-1', driver: DriverProfile.fromJson(_driverJson));
      final auth = BackendAuthService(client: fakeServer(meStatus: 401), store: store, baseUrl: 'http://erp.test');
      expect(await auth.restore(), isNull);
      expect(store.session, isNull);
    });

    test('no signal on start-up keeps the driver logged in', () async {
      final store = MemorySessionStore()
        ..session = DriverSession(token: 'tok-1', driver: DriverProfile.fromJson(_driverJson));
      final auth = BackendAuthService(
        client: MockClient((_) async => throw http.ClientException('down')),
        store: store,
        baseUrl: 'http://erp.test',
      );
      expect((await auth.restore())?.token, 'tok-1');
    });
  });

  group('Login page', () {
    Future<void> pumpApp(WidgetTester tester, AuthService auth) async {
      tester.view.physicalSize = const Size(1080, 2340);
      tester.view.devicePixelRatio = 3;
      addTearDown(tester.view.reset);
      await tester.pumpWidget(
        CanaanCaptainApp(
          auth: auth,
          servicesFor: (_) => AppServices(
            trips: const DemoTripService(),
            documents: const DemoDocumentsService(),
            attendance: const DemoMonthAttendanceService(),
            odometer: MemoryOdometerStore(),
            expenses: DemoExpensesService(),
          ),
        ),
      );
      await tester.pumpAndSettle();
    }

    testWidgets('checks the phone number before calling the server', (tester) async {
      final calls = <String>[];
      await pumpApp(
        tester,
        BackendAuthService(
          client: fakeServer(calls: calls),
          store: MemorySessionStore(),
        ),
      );
      expect(find.byType(LoginPage), findsOneWidget);
      await tester.enterText(find.byKey(const Key('login-phone')), '98765');
      await tester.enterText(find.byKey(const Key('login-password')), 'secret');
      await tester.tap(find.byKey(const Key('login-submit')));
      await tester.pumpAndSettle();
      expect(find.text('Enter your 10-digit phone number.'), findsOneWidget);
      expect(calls, isEmpty);
    });

    testWidgets('a wrong password shows the message', (tester) async {
      await pumpApp(tester, BackendAuthService(client: fakeServer(), store: MemorySessionStore()));
      await tester.enterText(find.byKey(const Key('login-phone')), '9876543210');
      await tester.enterText(find.byKey(const Key('login-password')), 'nope');
      await tester.tap(find.byKey(const Key('login-submit')));
      await tester.pumpAndSettle();
      expect(find.text('Wrong phone number or password'), findsOneWidget);
      expect(find.byType(LoginPage), findsOneWidget);
    });

    testWidgets('logging in opens the dashboard with the driver\'s name; log out returns', (tester) async {
      await pumpApp(tester, BackendAuthService(client: fakeServer(), store: MemorySessionStore()));
      await tester.enterText(find.byKey(const Key('login-phone')), '9876543210');
      await tester.enterText(find.byKey(const Key('login-password')), 'secret');
      await tester.tap(find.byKey(const Key('login-submit')));
      await tester.pumpAndSettle();
      expect(find.byType(LoginPage), findsNothing);
      expect(find.textContaining('Good'), findsOneWidget);
      expect(find.textContaining('Ravi'), findsOneWidget);

      await tester.tap(find.byKey(const Key('profile-button')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('profile-card')), findsOneWidget);
      expect(find.text('CGI-D007'), findsOneWidget);
      expect(find.text('+91 98765 43210'), findsOneWidget);
      expect(find.text('Select Language'), findsOneWidget);
      // தமிழ் / हिन्दी: every screen switches at once, the card included.
      await tester.tap(find.byKey(const Key('language-Tamil')));
      await tester.pumpAndSettle();
      expect(appLanguage.value, 'Tamil');
      expect(find.text('மொழியை தேர்ந்தெடுங்கள்'), findsOneWidget);
      expect(find.text('ட்ரிப்ஸ்'), findsOneWidget); // the bottom bar behind the card
      expect(find.textContaining('வணக்கம்'), findsOneWidget); // the greeting
      await tester.tap(find.byKey(const Key('language-Hindi')));
      await tester.pumpAndSettle();
      expect(appLanguage.value, 'Hindi');
      expect(find.text('भाषा चुनें'), findsOneWidget);
      expect(find.text('ट्रिप'), findsOneWidget); // the bottom bar behind the card
      await tester.tap(find.byKey(const Key('language-English')));
      await tester.pumpAndSettle();
      expect(find.text('Trips'), findsOneWidget);
      // The × closes the card; the button opens it again.
      await tester.tap(find.byKey(const Key('profile-close')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('profile-card')), findsNothing);
      await tester.tap(find.byKey(const Key('profile-button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('logout-button')));
      await tester.pumpAndSettle();
      expect(find.byType(LoginPage), findsOneWidget);
    });

    testWidgets('demo mode logs in without a server', (tester) async {
      await pumpApp(tester, DemoAuthService(store: MemorySessionStore()));
      await tester.enterText(find.byKey(const Key('login-phone')), '9876543210');
      await tester.enterText(find.byKey(const Key('login-password')), 'anything');
      await tester.tap(find.byKey(const Key('login-submit')));
      await tester.pumpAndSettle();
      expect(find.text('Demo'), findsOneWidget); // the name, on its own line under the greeting
    });
  });
}
