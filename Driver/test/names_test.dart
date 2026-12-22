import 'package:captain/main.dart' show phoneText;
import 'package:captain/names.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('the greeting uses the first real word of the name', () {
    expect(callName('RAMESH R - 3350'), 'Ramesh');
    expect(callName('D. MANUEL JEBARSON'), 'Manuel');
    expect(callName('R.K. SELVAM - 1021'), 'Selvam');
    expect(callName('Manuel Jebarson D'), 'Manuel');
    expect(callName('MURUGAN'), 'Murugan');
    expect(callName('Demo Driver'), 'Demo');
  });

  test('the profile shows the whole name without the code', () {
    expect(displayName('RAMESH R - 3350'), 'Ramesh R');
    expect(displayName('SAKTHI KUMAR S - 2210'), 'Sakthi Kumar S');
    expect(displayName('d. manuel'), 'D Manuel');
  });

  test('the profile card spaces the phone number', () {
    expect(phoneText('9787438572'), '+91 97874 38572');
  });
}
