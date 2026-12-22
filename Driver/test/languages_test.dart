import 'dart:io';

import 'package:captain/l10n.dart';
import 'package:captain/l10n_hi.dart';
import 'package:captain/l10n_kn.dart';
import 'package:captain/l10n_ml.dart';
import 'package:captain/l10n_ta.dart';
import 'package:captain/l10n_te.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  tearDown(() => appLanguage.value = 'English');

  test('every text the app shows through tr() has every language', () {
    final used = <String>{};
    final pattern = RegExp(r"""tr\(\s*(['"])((?:\\.|(?!\1).)*)\1""");
    for (final f in Directory('lib').listSync(recursive: true).whereType<File>()) {
      if (!f.path.endsWith('.dart') || f.path.contains('l10n')) continue;
      for (final m in pattern.allMatches(f.readAsStringSync())) {
        used.add(m.group(2)!.replaceAll(r"\'", "'"));
      }
    }
    final missing = used.where((k) => !kTamil.containsKey(k)).toList();
    expect(missing, isEmpty, reason: 'No Tamil for: $missing');
    final noHindi = used.where((k) => !kHindi.containsKey(k)).toList();
    expect(noHindi, isEmpty, reason: 'No Hindi for: $noHindi');
    final noTelugu = used.where((k) => !kTelugu.containsKey(k)).toList();
    expect(noTelugu, isEmpty, reason: 'No Telugu for: $noTelugu');
    final noKannada = used.where((k) => !kKannada.containsKey(k)).toList();
    expect(noKannada, isEmpty, reason: 'No Kannada for: $noKannada');
    final noMalayalam = used.where((k) => !kMalayalam.containsKey(k)).toList();
    expect(noMalayalam, isEmpty, reason: 'No Malayalam for: $noMalayalam');
    // Both tables hold the same texts, server messages included.
    expect(kHindi.keys.toSet(), kTamil.keys.toSet());
    expect(kHindiServer.keys.toSet(), kTamilServer.keys.toSet());
    expect(kHindiServerPatterns.map((p) => p.$1.pattern), kTamilServerPatterns.map((p) => p.$1.pattern));
    expect(kTelugu.keys.toSet(), kTamil.keys.toSet());
    expect(kTeluguServer.keys.toSet(), kTamilServer.keys.toSet());
    expect(kTeluguServerPatterns.map((p) => p.$1.pattern), kTamilServerPatterns.map((p) => p.$1.pattern));
    for (final (words, server, patterns) in [
      (kKannada, kKannadaServer, kKannadaServerPatterns),
      (kMalayalam, kMalayalamServer, kMalayalamServerPatterns),
    ]) {
      expect(words.keys.toSet(), kTamil.keys.toSet());
      expect(server.keys.toSet(), kTamilServer.keys.toSet());
      expect(patterns.map((p) => p.$1.pattern), kTamilServerPatterns.map((p) => p.$1.pattern));
    }
  });

  test('every language keeps every {name} part of the English', () {
    final part = RegExp(r'\{\w+\}');
    for (final e in [
      ...kTamil.entries,
      ...kHindi.entries,
      ...kTelugu.entries,
      ...kKannada.entries,
      ...kMalayalam.entries,
    ]) {
      final en = part.allMatches(e.key).map((m) => m.group(0)).toSet();
      final ta = part.allMatches(e.value).map((m) => m.group(0)).toSet();
      expect(ta, en, reason: e.key);
    }
  });

  test('tr: English by default, Tamil when picked, names filled in', () {
    expect(tr('Trips'), 'Trips');
    expect(tr('{trip} started. Safe journey!', {'trip': 'TRP-1'}), 'TRP-1 started. Safe journey!');
    appLanguage.value = 'Tamil';
    expect(tr('Trips'), 'ட்ரிப்ஸ்');
    expect(tr('{trip} started. Safe journey!', {'trip': 'TRP-1'}), 'TRP-1 தொடங்கியது. பத்திரமாக போய் வாருங்கள்!');
    expect(tr('Text with no Tamil yet'), 'Text with no Tamil yet');
    expect(monthShort(12), 'டிச.');
  });

  test("the server's messages in Tamil: word for word, by pattern, else as sent", () {
    appLanguage.value = 'Tamil';
    expect(trServer('Trip not found'), 'ட்ரிப் கிடைக்கவில்லை');
    expect(trServer('Take a photo of the Trip Sheet.'), 'ட்ரிப் ஷீட்டை போட்டோ எடுங்கள்.');
    expect(
      trServer('Finish TRP-2926 first. Only one trip can be under way at a time.'),
      'முதலில் TRP-2926-ஐ முடியுங்கள். ஒரே நேரத்தில் ஒரு ட்ரிப் மட்டுமே நடக்க முடியும்.',
    );
    expect(trServer('The amount must be between ₹1 and ₹1,00,000.'), 'தொகை ₹1 முதல் ₹1,00,000 வரை இருக்க வேண்டும்.');
    expect(trServer('Something new from the server'), 'Something new from the server');
    appLanguage.value = 'English';
    expect(trServer('Trip not found'), 'Trip not found');
  });

  test('Hindi: words, months and server messages', () {
    appLanguage.value = 'Hindi';
    expect(tr('Trips'), 'ट्रिप');
    expect(tr('{trip} completed. Thank you!', {'trip': 'TRP-1'}), 'TRP-1 पूरी हो गई। धन्यवाद!');
    expect(monthShort(12), 'दिस.');
    expect(weekdayLong(2), 'मंगलवार');
    expect(trServer('Trip not found'), 'ट्रिप नहीं मिली');
    expect(trServer('The amount must be between ₹1 and ₹1,00,000.'), 'रकम ₹1 से ₹1,00,000 के बीच होनी चाहिए।');
    expect(trServer('Something new from the server'), 'Something new from the server');
  });

  test('Telugu: words, months, days and server messages', () {
    appLanguage.value = 'Telugu';
    expect(languageCode, 'te');
    expect(tr('Trips'), 'ట్రిప్‌లు');
    expect(tr('{trip} completed. Thank you!', {'trip': 'TRP-1'}), 'TRP-1 పూర్తయింది. ధన్యవాదాలు!');
    expect(monthShort(12), 'డిసెం.');
    expect(monthLong(1), 'జనవరి');
    expect(weekdayLong(2), 'మంగళవారం');
    expect(weekdayShort(7), 'ఆది');
    expect(trServer('Trip not found'), 'ట్రిప్ దొరకలేదు');
    expect(trServer('The amount must be between ₹1 and ₹1,00,000.'), 'మొత్తం ₹1 నుండి ₹1,00,000 మధ్య ఉండాలి.');
    expect(
      trServer('Today is already marked On Trip. Please talk to the office to change it.'),
      'ఈ రోజు ఇప్పటికే On Trip అని ఉంది. మార్చడానికి ఆఫీస్‌తో మాట్లాడండి.',
    );
    expect(trServer('Something new from the server'), 'Something new from the server');
    expect(notEnglish, isTrue);
  });

  test('Kannada and Malayalam: words, months, days and server messages', () {
    appLanguage.value = 'Kannada';
    expect(languageCode, 'kn');
    expect(tr('Trips'), 'ಟ್ರಿಪ್‌ಗಳು');
    expect(tr('{trip} completed. Thank you!', {'trip': 'TRP-1'}), 'TRP-1 ಮುಗಿಯಿತು. ಧನ್ಯವಾದಗಳು!');
    expect(monthLong(1), 'ಜನವರಿ');
    expect(weekdayShort(7), 'ಭಾನು');
    expect(trServer('Trip not found'), 'ಟ್ರಿಪ್ ಸಿಗಲಿಲ್ಲ');
    expect(trServer('Finish TRP-9 first. Only one trip can be under way at a time.'), contains('TRP-9'));

    appLanguage.value = 'Malayalam';
    expect(languageCode, 'ml');
    expect(tr('Trips'), 'ട്രിപ്പുകൾ');
    expect(monthShort(12), 'ഡിസം.');
    expect(weekdayLong(1), 'തിങ്കളാഴ്ച');
    expect(trServer('The amount must be between ₹1 and ₹50,000.'), 'തുക ₹1 നും ₹50,000 നും ഇടയിൽ ആയിരിക്കണം.');
    expect(trServer('Something new from the server'), 'Something new from the server');
    expect(notEnglish, isTrue);
    appLanguage.value = 'English';
  });
}
