import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';

import 'attendance/attendance_card.dart';
import 'auth/auth_service.dart';
import 'auth/login_page.dart';
import 'dashboard_tiles.dart';
import 'fuel/fuel_service.dart';
import 'fuel/fuel_tab.dart';
import 'glass_nav_bar.dart';
import 'l10n.dart';
import 'motion.dart';
import 'names.dart';
import 'profile_photo.dart';
import 'theme.dart';
import 'trips/trip_card.dart';
import 'trips/trips_tab.dart';
import 'services.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  await loadLanguage(); // the language picked last time
  runApp(CanaanCaptainApp(auth: buildAuthService()));
}

class CanaanCaptainApp extends StatefulWidget {
  const CanaanCaptainApp({super.key, required this.auth, this.servicesFor = buildAppServices});

  final AuthService auth;

  /// Where the logged-in driver's data comes from (tests pass fakes).
  final AppServices Function(DriverSession) servicesFor;

  @override
  State<CanaanCaptainApp> createState() => _CanaanCaptainAppState();
}

class _CanaanCaptainAppState extends State<CanaanCaptainApp> {
  @override
  void initState() {
    super.initState();
    appLanguage.addListener(_languageChanged);
  }

  @override
  void dispose() {
    appLanguage.removeListener(_languageChanged);
    super.dispose();
  }

  /// A new language: every screen redraws its text at once, keeping its state.
  void _languageChanged() {
    setState(() {});
    rebuildAllText();
  }

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'Canaan Captain',
      debugShowCheckedModeBanner: false,
      theme: buildAppTheme(),
      locale: Locale(languageCode),
      supportedLocales: const [Locale('en'), Locale('ta'), Locale('hi'), Locale('te'), Locale('kn'), Locale('ml')],
      localizationsDelegates: GlobalMaterialLocalizations.delegates,
      home: AuthGate(auth: widget.auth, servicesFor: widget.servicesFor),
    );
  }
}

/// Shows the login page until a driver is logged in, then the app. A saved
/// login is checked with the server on start-up (see AuthService.restore).
class AuthGate extends StatefulWidget {
  const AuthGate({super.key, required this.auth, this.servicesFor = buildAppServices});

  final AuthService auth;
  final AppServices Function(DriverSession) servicesFor;

  @override
  State<AuthGate> createState() => _AuthGateState();
}

class _AuthGateState extends State<AuthGate> {
  bool _checking = true;
  DriverSession? _session;

  @override
  void initState() {
    super.initState();
    widget.auth.restore().then((s) {
      if (mounted) {
        setState(() {
          _session = s;
          _checking = false;
        });
      }
    });
  }

  Future<void> _logout() async {
    final session = _session;
    setState(() => _session = null);
    if (session != null) await widget.auth.logout(session);
  }

  @override
  Widget build(BuildContext context) {
    // Splash → login → app cross-fade instead of cutting (user, 2026-12-20).
    return AnimatedSwitcher(
      duration: Motion.medium,
      switchInCurve: Motion.curve,
      switchOutCurve: Curves.easeIn,
      transitionBuilder: (child, a) => FadeTransition(
        opacity: a,
        child: ScaleTransition(scale: Tween(begin: 0.98, end: 1.0).animate(a), child: child),
      ),
      child: _screen(),
    );
  }

  Widget _screen() {
    if (_checking) {
      return const Scaffold(
        key: ValueKey('splash'),
        backgroundColor: Colors.white,
        body: Center(child: Image(image: AssetImage('images/companylogo.png'), height: 72)),
      );
    }
    final session = _session;
    if (session == null) {
      return LoginPage(
        key: const ValueKey('login'),
        auth: widget.auth,
        onLoggedIn: (s) => setState(() => _session = s),
      );
    }
    return HomeShell(
      key: ValueKey(session.token),
      driver: session.driver,
      services: widget.servicesFor(session),
      onLogout: _logout,
    );
  }
}

class HomeShell extends StatefulWidget {
  const HomeShell({super.key, required this.driver, required this.services, required this.onLogout});

  final DriverProfile driver;
  final AppServices services;
  final VoidCallback onLogout;

  @override
  State<HomeShell> createState() => _HomeShellState();
}

class _HomeShellState extends State<HomeShell> {
  final PageController _pageController = PageController();
  final _tripsShown = ValueNotifier<int>(0); // tells the Trips tab to fetch again when opened
  int _index = 0;

  /// The driver's photo from Our Drivers, fetched once; null shows the drawn placeholder.
  late final Future<Uint8List?> _photo = widget.services.documents.myPhoto().catchError((_) => null);

  /// The Diesel and AdBlue fills, asked for as soon as the Dashboard is drawn,
  /// so the first visit to those tabs shows the list at once, no spinner
  /// (user, 2026-12-20: buttery). Problems still show on the tab itself.
  Future<List<FuelFill>>? _dieselEarly, _adblueEarly;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      setState(() {
        _dieselEarly = widget.services.fuel.fills()..ignore();
        _adblueEarly = widget.services.adblue.fills()..ignore();
      });
    });
  }

  @override
  void dispose() {
    _pageController.dispose();
    _tripsShown.dispose();
    super.dispose();
  }

  /// A tab tap: one page slides in, even from a far tab (it starts next door,
  /// so the pages between are never built or drawn on the way).
  void _goTo(int i) {
    if (i == _index || !_pageController.hasClients) return;
    final from = _pageController.page?.round() ?? _index;
    if ((i - from).abs() > 1) _pageController.jumpToPage(i > from ? i - 1 : i + 1);
    setState(() => _index = i); // the tab bar answers at once
    _pageController.animateToPage(i, duration: Motion.page, curve: Motion.curve);
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: Colors.white,
      // Pages run on under the glass bar (each leaves room at the end).
      extendBody: true,
      body: SafeArea(
        bottom: false,
        child: Column(
          children: [
            Padding(
              padding: const EdgeInsets.all(16),
              child: Row(
                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                crossAxisAlignment: CrossAxisAlignment.center,
                children: [
                  const Image(image: AssetImage('images/companylogo.png'), height: 48),
                  // Driver profile photo (placeholder until a real photo is wired in);
                  // tapping it shows who is logged in and the Log out button.
                  Pressable(
                    scale: 0.9,
                    child: InkWell(
                      key: const Key('profile-button'),
                      customBorder: const CircleBorder(),
                      onTap: () => showProfileSheet(context, widget.driver, widget.onLogout, _photo),
                      child: ProfilePhoto(photo: _photo, size: 48), // same height as the company logo
                    ),
                  ),
                ],
              ),
            ),
            // Swipeable pages, kept in sync with the bottom selector
            Expanded(
              child: PageView(
                controller: _pageController,
                // The page next door is built ahead (off screen), so a swipe or
                // tap never waits for it to load.
                allowImplicitScrolling: true,
                onPageChanged: (i) {
                  if (i != _index) setState(() => _index = i);
                  if (i == 1) _tripsShown.value++;
                },
                // Each tab stays alive off screen: coming back is instant, same place.
                children: [
                  KeepAlivePage(
                    child: DashboardPage(
                      driver: widget.driver,
                      services: widget.services,
                      onLoggedOut: widget.onLogout,
                    ),
                  ),
                  TripsTab(
                    service: widget.services.trips,
                    expenses: widget.services.expenses,
                    onLoggedOut: widget.onLogout,
                    shown: _tripsShown,
                  ),
                  KeepAlivePage(
                    child: FuelTab(service: widget.services.fuel, early: _dieselEarly, onLoggedOut: widget.onLogout),
                  ),
                  KeepAlivePage(
                    child: FuelTab(
                      service: widget.services.adblue,
                      fluid: Fluid.adblue,
                      early: _adblueEarly,
                      onLoggedOut: widget.onLogout,
                    ),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
      bottomNavigationBar: GlassNavBar(
        index: _index,
        onTap: _goTo,
        items: [
          GlassNavItem(icon: Icons.dashboard_outlined, selectedIcon: Icons.dashboard, label: tr('Dashboard')),
          GlassNavItem(icon: Icons.route_outlined, selectedIcon: Icons.route, label: tr('Trips')),
          GlassNavItem(
            icon: Icons.local_gas_station_outlined,
            selectedIcon: Icons.local_gas_station,
            label: tr('Fuel'),
          ),
          GlassNavItem(icon: Icons.water_drop_outlined, selectedIcon: Icons.water_drop, label: tr('AdBlue')),
        ],
      ),
    );
  }
}

/// Good morning (before 12), Good afternoon (before 5 pm), Good evening:
/// the same rule as the ERP's greeting, on the phone's own clock.
String greetingFor(DateTime now) {
  if (now.hour < 12) return tr('Good Morning');
  if (now.hour < 17) return tr('Good Afternoon');
  return tr('Good Evening');
}

/// "9787438572" -> "+91 97874 38572".
String phoneText(String phone) {
  final d = phone.replaceAll(RegExp(r'\D'), '');
  if (d.length == 10) return '+91 ${d.substring(0, 5)} ${d.substring(5)}';
  return '+91 $phone';
}

/// Each language's button shows its own name in its own script.
const _languageNames = {
  'English': 'English',
  'Tamil': 'தமிழ்',
  'Hindi': 'हिन्दी',
  'Telugu': 'తెలుగు',
  'Kannada': 'ಕನ್ನಡ',
  'Malayalam': 'മലയാളം',
};

/// Who is logged in, and Log out: a card in the middle of the screen.
void showProfileSheet(BuildContext context, DriverProfile driver, VoidCallback onLogout, Future<Uint8List?> photo) {
  const red = Color(0xFFB42318);
  const muted = Color(0xFF6B7280);
  final name = displayName(driver.name);

  Widget row(IconData icon, String label, String value) => Row(
    children: [
      Container(
        width: 40,
        height: 40,
        decoration: BoxDecoration(color: const Color(0xFFF1F4F8), borderRadius: BorderRadius.circular(12)),
        child: Icon(icon, size: 20, color: kNavy),
      ),
      const SizedBox(width: 14),
      Expanded(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(label, style: const TextStyle(fontSize: 12, color: muted)),
            const SizedBox(height: 2),
            Text(
              value,
              style: const TextStyle(fontSize: 15.5, fontWeight: FontWeight.w600, color: kNavy),
            ),
          ],
        ),
      ),
    ],
  );

  showGeneralDialog<void>(
    context: context,
    barrierDismissible: true,
    barrierLabel: tr('Close'),
    barrierColor: kNavy.withValues(alpha: 0.35),
    transitionDuration: Motion.medium,
    transitionBuilder: (_, anim, _, child) {
      final curve = CurvedAnimation(parent: anim, curve: Motion.curve, reverseCurve: Curves.easeIn);
      return FadeTransition(
        opacity: curve,
        child: ScaleTransition(scale: Tween(begin: 0.9, end: 1.0).animate(curve), child: child),
      );
    },
    pageBuilder: (dialog, _, _) => Center(
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 28),
        child: Material(
          key: const Key('profile-card'),
          color: Colors.white,
          borderRadius: BorderRadius.circular(28),
          clipBehavior: Clip.antiAlias,
          elevation: 0,
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 380),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                // Header: initials in a gold-ringed circle, the name under it.
                Container(
                  color: const Color(0xFFEEF2F7),
                  padding: const EdgeInsets.fromLTRB(20, 16, 12, 24),
                  child: Column(
                    children: [
                      Align(
                        alignment: Alignment.topRight,
                        child: IconButton(
                          key: const Key('profile-close'),
                          onPressed: () => Navigator.of(dialog).pop(),
                          icon: const Icon(Icons.close_rounded, color: muted),
                          tooltip: tr('Close'),
                        ),
                      ),
                      Container(
                        padding: const EdgeInsets.all(3),
                        decoration: const BoxDecoration(shape: BoxShape.circle, color: kGold),
                        child: Container(
                          padding: const EdgeInsets.all(3),
                          decoration: const BoxDecoration(shape: BoxShape.circle, color: Colors.white),
                          child: ProfilePhoto(photo: photo, size: 84),
                        ),
                      ),
                      const SizedBox(height: 14),
                      Text(
                        name,
                        textAlign: TextAlign.center,
                        style: const TextStyle(fontSize: 22, fontWeight: FontWeight.w700, color: kNavy),
                      ),
                      const SizedBox(height: 2),
                      Text(tr('Driver, Canaan Global'), style: TextStyle(fontSize: 13.5, color: muted)),
                    ],
                  ),
                ),
                Padding(
                  padding: const EdgeInsets.fromLTRB(24, 22, 24, 24),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      row(Icons.badge_outlined, tr('Driver ID'), driver.driverId),
                      if (driver.phone != null) ...[
                        const SizedBox(height: 16),
                        row(Icons.phone_outlined, tr('Phone'), phoneText(driver.phone!)),
                      ],
                      const SizedBox(height: 22),
                      Row(
                        children: [
                          const Icon(Icons.translate_rounded, size: 18, color: muted),
                          const SizedBox(width: 8),
                          Flexible(
                            child: Text(tr('Select Language'), style: const TextStyle(fontSize: 13, color: muted)),
                          ),
                        ],
                      ),
                      const SizedBox(height: 10),
                      ValueListenableBuilder<String>(
                        valueListenable: appLanguage,
                        // Three to a row (six languages, 2026-12-21), all the same width.
                        builder: (_, picked, _) => LayoutBuilder(
                          builder: (context, box) => Wrap(
                            spacing: 8,
                            runSpacing: 8,
                            children: [
                              for (final lang in appLanguages)
                                SizedBox(
                                  width: (box.maxWidth - 16) / 3,
                                  child: Pressable(
                                    scale: 0.94,
                                    child: AnimatedContainer(
                                      duration: Motion.quick,
                                      curve: Motion.curve,
                                      decoration: BoxDecoration(
                                        color: lang == picked ? kNavy : const Color(0xFFF1F4F8),
                                        borderRadius: BorderRadius.circular(12),
                                      ),
                                      child: Material(
                                        color: Colors.transparent,
                                        borderRadius: BorderRadius.circular(12),
                                        child: InkWell(
                                          key: Key('language-$lang'),
                                          borderRadius: BorderRadius.circular(12),
                                          // A language not ready yet is shown, but can't be picked.
                                          onTap: readyLanguages.contains(lang) ? () => setLanguage(lang) : null,
                                          child: ConstrainedBox(
                                            constraints: const BoxConstraints(minHeight: 50),
                                            child: Column(
                                              mainAxisSize: MainAxisSize.min,
                                              mainAxisAlignment: MainAxisAlignment.center,
                                              children: [
                                                Text(
                                                  _languageNames[lang] ?? lang,
                                                  maxLines: 1,
                                                  overflow: TextOverflow.ellipsis,
                                                  style: TextStyle(
                                                    fontSize: 14.5,
                                                    fontWeight: FontWeight.w600,
                                                    color: lang == picked
                                                        ? Colors.white
                                                        : readyLanguages.contains(lang)
                                                        ? kNavy
                                                        : muted,
                                                  ),
                                                ),
                                                if (!readyLanguages.contains(lang))
                                                  Text(
                                                    tr('Soon'),
                                                    style: const TextStyle(fontSize: 10.5, color: muted),
                                                  ),
                                              ],
                                            ),
                                          ),
                                        ),
                                      ),
                                    ),
                                  ),
                                ),
                            ],
                          ),
                        ),
                      ),
                      const SizedBox(height: 26),
                      Pressable(
                        child: FilledButton.icon(
                          key: const Key('logout-button'),
                          onPressed: () {
                            Navigator.of(dialog).pop();
                            onLogout();
                          },
                          icon: const Icon(Icons.logout_rounded, size: 20),
                          label: Text(
                            tr('Log out'),
                            style: const TextStyle(fontSize: 15.5, fontWeight: FontWeight.w700),
                          ),
                          style: FilledButton.styleFrom(
                            backgroundColor: const Color(0xFFFDF0EF),
                            foregroundColor: red,
                            minimumSize: const Size.fromHeight(52),
                            shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    ),
  );
}

class DashboardPage extends StatefulWidget {
  const DashboardPage({super.key, required this.driver, required this.services, this.onLoggedOut});

  final DriverProfile driver;
  final AppServices services;
  final VoidCallback? onLoggedOut;

  @override
  State<DashboardPage> createState() => _DashboardPageState();
}

class _DashboardPageState extends State<DashboardPage> {
  final _tripCard = GlobalKey<TripCardState>();
  final _attendanceCard = GlobalKey<AttendanceCardState>();

  @override
  Widget build(BuildContext context) {
    final driver = widget.driver;
    // Scrolls, so the Attendance Card can grow to show the whole selfie.
    // Pull down to load the trip again.
    return RefreshIndicator(
      color: kNavy,
      // Pull down: the trip and today's attendance (the office may have changed it).
      onRefresh: () async {
        await Future.wait([
          _tripCard.currentState?.reload() ?? Future<void>.value(),
          _attendanceCard.currentState?.reload() ?? Future<void>.value(),
        ]);
      },
      child: ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: EdgeInsets.only(bottom: 24 + MediaQuery.paddingOf(context).bottom), // clear of the glass bar
        children: [
          // Greeting, in the gap between the logo and the first card
          // The greeting and the cards come in one after another (user, 2026-12-20).
          Reveal(
            child: Padding(
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 22),
              // Two lines (user, 2026-12-21): a quiet "Good Morning," over the
              // name in bold, instead of one heavy line.
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    '${greetingFor(DateTime.now())},',
                    style: const TextStyle(
                      fontSize: 16,
                      fontWeight: FontWeight.w500,
                      color: Color(0xFF7A8599),
                      letterSpacing: 0.1,
                    ),
                  ),
                  const SizedBox(height: 2),
                  Text(
                    callName(driver.name),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(
                      fontSize: 30,
                      fontWeight: FontWeight.w700,
                      color: kNavy,
                      letterSpacing: -0.6,
                      height: 1.15,
                    ),
                  ),
                ],
              ),
            ),
          ),
          // Attendance Card: where drivers mark their attendance
          Reveal(
            index: 1,
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16),
              child: AttendanceCard(key: _attendanceCard, driverId: driver.driverId, service: widget.services.today),
            ),
          ),
          // Trip Card: the driver's trip now
          Reveal(
            index: 2,
            child: Padding(
              padding: const EdgeInsets.fromLTRB(16, 16, 16, 0),
              child: TripCard(
                key: _tripCard,
                service: widget.services.trips,
                odometer: widget.services.odometer,
                expenses: widget.services.expenses,
                onLoggedOut: widget.onLoggedOut,
              ),
            ),
          ),
          // The small cards: documents side by side, then Attendance
          Reveal(
            index: 3,
            child: Padding(
              padding: const EdgeInsets.fromLTRB(16, 16, 16, 0),
              child: DashboardTiles(
                documents: widget.services.documents,
                attendance: widget.services.attendance,
                onLoggedOut: widget.onLoggedOut,
              ),
            ),
          ),
        ],
      ),
    );
  }
}
