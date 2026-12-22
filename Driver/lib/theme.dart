import 'package:flutter/material.dart';

import 'motion.dart';

/// Canaan Captain's brand colours.
const Color kNavy = Color(0xFF1F3354);
const Color kGold = Color(0xFFC9A23A);

/// The font used on every screen: Inter, as on the Canaan ERP website.
const String kFontFamily = 'Inter';

/// The app-wide theme. Every Text, button and bar picks up Inter from here,
/// so screens never set a font themselves.
ThemeData buildAppTheme() => ThemeData(
  fontFamily: kFontFamily,
  // Tamil letters come from Noto Sans Tamil (bundled), drawn next to Inter.
  fontFamilyFallback: const [
    'NotoSansTamil',
    'NotoSansDevanagari',
    'NotoSansTelugu',
    'NotoSansKannada',
    'NotoSansMalayalam',
  ],
  // Every page slides in the same way (motion.dart, user 2026-12-20).
  pageTransitionsTheme: const PageTransitionsTheme(
    builders: {
      TargetPlatform.android: SlidePageTransitionsBuilder(),
      TargetPlatform.iOS: SlidePageTransitionsBuilder(),
    },
  ),
  // A clean ripple that starts at once (no first-tap shader warm-up).
  splashFactory: InkRipple.splashFactory,
);
