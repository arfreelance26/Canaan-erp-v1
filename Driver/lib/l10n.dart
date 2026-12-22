import 'package:flutter/widgets.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';

import 'l10n_hi.dart';
import 'l10n_kn.dart';
import 'l10n_ml.dart';
import 'l10n_ta.dart';
import 'l10n_te.dart';

/// The languages on the profile card (user, 2026-12-15; Telugu, Kannada and
/// Malayalam 2026-12-21).
const appLanguages = ['English', 'Tamil', 'Hindi', 'Telugu', 'Kannada', 'Malayalam'];
const readyLanguages = {'English', 'Tamil', 'Hindi', 'Telugu', 'Kannada', 'Malayalam'};

/// The picked language, saved on the phone. Every screen reads it through [tr].
final appLanguage = ValueNotifier<String>('English');

bool get isTamil => appLanguage.value == 'Tamil';
bool get isHindi => appLanguage.value == 'Hindi';

/// Any language but English: no letter spacing (it breaks the letters apart)
/// and a little more room for the longer words.
bool get notEnglish => appLanguage.value != 'English';

/// One language's words, server messages, months and days.
typedef _Lang = ({
  String code,
  Map<String, String> words,
  Map<String, String> server,
  List<(RegExp, String)> patterns,
  List<String> monthsShort,
  List<String> monthsLong,
  List<String> daysShort,
  List<String> daysLong,
});

final Map<String, _Lang> _langs = {
  'English': (
    code: 'en',
    words: const {},
    server: const {},
    patterns: const [],
    monthsShort: const ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
    monthsLong: const [
      'January', 'February', 'March', 'April', 'May', 'June', //
      'July', 'August', 'September', 'October', 'November', 'December',
    ],
    daysShort: const ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
    daysLong: const ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'],
  ),
  'Tamil': (
    code: 'ta',
    words: kTamil,
    server: kTamilServer,
    patterns: kTamilServerPatterns,
    monthsShort: const ['ஜன.', 'பிப்.', 'மார்ச்', 'ஏப்.', 'மே', 'ஜூன்', 'ஜூலை', 'ஆக.', 'செப்.', 'அக்.', 'நவ.', 'டிச.'],
    monthsLong: const [
      'ஜனவரி', 'பிப்ரவரி', 'மார்ச்', 'ஏப்ரல்', 'மே', 'ஜூன்', //
      'ஜூலை', 'ஆகஸ்ட்', 'செப்டம்பர்', 'அக்டோபர்', 'நவம்பர்', 'டிசம்பர்',
    ],
    daysShort: const ['திங்கள்', 'செவ்வாய்', 'புதன்', 'வியாழன்', 'வெள்ளி', 'சனி', 'ஞாயிறு'],
    daysLong: const ['திங்கள்', 'செவ்வாய்', 'புதன்', 'வியாழன்', 'வெள்ளி', 'சனி', 'ஞாயிறு'],
  ),
  'Hindi': (
    code: 'hi',
    words: kHindi,
    server: kHindiServer,
    patterns: kHindiServerPatterns,
    monthsShort: const ['जन.', 'फ़र.', 'मार्च', 'अप्रै.', 'मई', 'जून', 'जुला.', 'अग.', 'सित.', 'अक्टू.', 'नव.', 'दिस.'],
    monthsLong: const [
      'जनवरी', 'फ़रवरी', 'मार्च', 'अप्रैल', 'मई', 'जून', //
      'जुलाई', 'अगस्त', 'सितंबर', 'अक्टूबर', 'नवंबर', 'दिसंबर',
    ],
    daysShort: const ['सोम', 'मंगल', 'बुध', 'गुरु', 'शुक्र', 'शनि', 'रवि'],
    daysLong: const ['सोमवार', 'मंगलवार', 'बुधवार', 'गुरुवार', 'शुक्रवार', 'शनिवार', 'रविवार'],
  ),
  'Telugu': (
    code: 'te',
    words: kTelugu,
    server: kTeluguServer,
    patterns: kTeluguServerPatterns,
    monthsShort: const [
      'జన.', 'ఫిబ్ర.', 'మార్చి', 'ఏప్రి.', 'మే', 'జూన్', //
      'జులై', 'ఆగ.', 'సెప్టె.', 'అక్టో.', 'నవం.', 'డిసెం.',
    ],
    monthsLong: const [
      'జనవరి', 'ఫిబ్రవరి', 'మార్చి', 'ఏప్రిల్', 'మే', 'జూన్', //
      'జులై', 'ఆగస్టు', 'సెప్టెంబర్', 'అక్టోబర్', 'నవంబర్', 'డిసెంబర్',
    ],
    daysShort: const ['సోమ', 'మంగళ', 'బుధ', 'గురు', 'శుక్ర', 'శని', 'ఆది'],
    daysLong: const ['సోమవారం', 'మంగళవారం', 'బుధవారం', 'గురువారం', 'శుక్రవారం', 'శనివారం', 'ఆదివారం'],
  ),
  'Kannada': (
    code: 'kn',
    words: kKannada,
    server: kKannadaServer,
    patterns: kKannadaServerPatterns,
    monthsShort: const [
      'ಜನ.', 'ಫೆಬ್ರ.', 'ಮಾರ್ಚ್', 'ಏಪ್ರಿ.', 'ಮೇ', 'ಜೂನ್', //
      'ಜುಲೈ', 'ಆಗ.', 'ಸೆಪ್ಟೆಂ.', 'ಅಕ್ಟೋ.', 'ನವೆಂ.', 'ಡಿಸೆಂ.',
    ],
    monthsLong: const [
      'ಜನವರಿ', 'ಫೆಬ್ರವರಿ', 'ಮಾರ್ಚ್', 'ಏಪ್ರಿಲ್', 'ಮೇ', 'ಜೂನ್', //
      'ಜುಲೈ', 'ಆಗಸ್ಟ್', 'ಸೆಪ್ಟೆಂಬರ್', 'ಅಕ್ಟೋಬರ್', 'ನವೆಂಬರ್', 'ಡಿಸೆಂಬರ್',
    ],
    daysShort: const ['ಸೋಮ', 'ಮಂಗಳ', 'ಬುಧ', 'ಗುರು', 'ಶುಕ್ರ', 'ಶನಿ', 'ಭಾನು'],
    daysLong: const ['ಸೋಮವಾರ', 'ಮಂಗಳವಾರ', 'ಬುಧವಾರ', 'ಗುರುವಾರ', 'ಶುಕ್ರವಾರ', 'ಶನಿವಾರ', 'ಭಾನುವಾರ'],
  ),
  'Malayalam': (
    code: 'ml',
    words: kMalayalam,
    server: kMalayalamServer,
    patterns: kMalayalamServerPatterns,
    monthsShort: const [
      'ജനു.', 'ഫെബ്രു.', 'മാർച്ച്', 'ഏപ്രി.', 'മേയ്', 'ജൂൺ', //
      'ജൂലൈ', 'ഓഗ.', 'സെപ്റ്റ.', 'ഒക്ടോ.', 'നവം.', 'ഡിസം.',
    ],
    monthsLong: const [
      'ജനുവരി', 'ഫെബ്രുവരി', 'മാർച്ച്', 'ഏപ്രിൽ', 'മേയ്', 'ജൂൺ', //
      'ജൂലൈ', 'ഓഗസ്റ്റ്', 'സെപ്റ്റംബർ', 'ഒക്ടോബർ', 'നവംബർ', 'ഡിസംബർ',
    ],
    daysShort: const ['തിങ്കൾ', 'ചൊവ്വ', 'ബുധൻ', 'വ്യാഴം', 'വെള്ളി', 'ശനി', 'ഞായർ'],
    daysLong: const ['തിങ്കളാഴ്ച', 'ചൊവ്വാഴ്ച', 'ബുധനാഴ്ച', 'വ്യാഴാഴ്ച', 'വെള്ളിയാഴ്ച', 'ശനിയാഴ്ച', 'ഞായറാഴ്ച'],
  ),
};

_Lang get _lang => _langs[appLanguage.value] ?? _langs['English']!;

/// The phone's language code for the picked language.
String get languageCode => _lang.code;

/// [en] in the picked language. The English text is the key (see l10n_ta.dart
/// and the other tables); {name} parts are filled from [args]. Text with no
/// translation yet stays English.
String tr(String en, [Map<String, Object?> args = const {}]) {
  var s = _lang.words[en] ?? en;
  args.forEach((k, v) => s = s.replaceAll('{$k}', '${v ?? ''}'));
  return s;
}

/// A trip status from the server, as the driver reads it.
String trStatus(String status) => tr(status);

/// A message the server sent (an error's "detail"), in the picked language:
/// exact ones from the table, the rest by pattern, else as sent.
String trServer(String message) {
  if (!notEnglish) return message;
  final lang = _lang;
  final exact = lang.server[message] ?? lang.words[message];
  if (exact != null) return exact;
  for (final (pattern, words) in lang.patterns) {
    final m = pattern.firstMatch(message);
    if (m != null) {
      var s = words;
      for (var i = 1; i <= m.groupCount; i++) {
        s = s.replaceAll('{$i}', m.group(i) ?? '');
      }
      return s;
    }
  }
  return message;
}

/// "Dec" / "டிச." / "दिस." for month 1-12.
String monthShort(int month) => _lang.monthsShort[month - 1];

/// "December" / "டிசம்பர்" / "दिसंबर".
String monthLong(int month) => _lang.monthsLong[month - 1];

/// "Tuesday" / "செவ்வாய்" / "मंगलवार" for DateTime.weekday 1-7.
String weekdayLong(int weekday) => _lang.daysLong[weekday - 1];

/// "Tue" / "செவ்வாய்" / "मंगल" for DateTime.weekday 1-7.
String weekdayShort(int weekday) => _lang.daysShort[weekday - 1];

/// Where the picked language is kept on the phone.
const _store = FlutterSecureStorage();
const _key = 'app_language';

/// Read the saved language at start-up (English when none, or no storage, as in tests).
Future<void> loadLanguage() async {
  try {
    final v = await _store.read(key: _key).timeout(const Duration(seconds: 3));
    if (v != null && readyLanguages.contains(v)) appLanguage.value = v;
  } catch (_) {}
}

/// Pick a language: every screen switches now, and it is saved for next time.
Future<void> setLanguage(String lang) async {
  if (!readyLanguages.contains(lang)) return;
  appLanguage.value = lang;
  try {
    await _store.write(key: _key, value: lang);
  } catch (_) {}
}

/// Rebuild every widget on screen after the language changes, keeping their
/// state (what is typed, what is loaded, which page is open).
void rebuildAllText() {
  void mark(Element e) {
    e.markNeedsBuild();
    e.visitChildren(mark);
  }

  WidgetsBinding.instance.rootElement?.visitChildren(mark);
}
