import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../config.dart';
import '../motion.dart';
import '../theme.dart';
import 'auth_service.dart';
import '../l10n.dart';

const _muted = Color(0xFF6B7280);
const _line = Color(0xFFE6E9EF);
const _danger = Color(0xFFB42318);

/// Phone number + password. Accounts come only from the ERP's "Our Drivers".
class LoginPage extends StatefulWidget {
  const LoginPage({super.key, required this.auth, required this.onLoggedIn});

  final AuthService auth;
  final ValueChanged<DriverSession> onLoggedIn;

  @override
  State<LoginPage> createState() => _LoginPageState();
}

class _LoginPageState extends State<LoginPage> {
  final _phone = TextEditingController();
  final _password = TextEditingController();
  final _passwordFocus = FocusNode();
  bool _hidden = true;
  bool _busy = false;
  String? _error;
  final _shaker = GlobalKey<ShakerState>(); // the form shakes "no" on a wrong login

  void _fail(String message) {
    setState(() => _error = message);
    _shaker.currentState?.shake();
  }

  @override
  void dispose() {
    _phone.dispose();
    _password.dispose();
    _passwordFocus.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    if (_busy) return;
    final phone = phoneKey(_phone.text);
    if (phone == null) {
      _fail(tr('Enter your 10-digit phone number.'));
      return;
    }
    if (_password.text.isEmpty) {
      _fail(tr('Enter your password.'));
      return;
    }
    FocusScope.of(context).unfocus();
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final session = await widget.auth.login(phone, _password.text);
      if (mounted) widget.onLoggedIn(session);
    } on AuthProblem catch (e) {
      if (mounted) _fail(e.message);
    } catch (_) {
      if (mounted) _fail(tr('Something went wrong. Please try again.'));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  InputDecoration _field(String label, {Widget? prefix, Widget? suffix}) => InputDecoration(
    labelText: label,
    labelStyle: const TextStyle(color: _muted),
    floatingLabelStyle: const TextStyle(color: kNavy, fontWeight: FontWeight.w600),
    prefixIcon: prefix,
    suffixIcon: suffix,
    filled: true,
    fillColor: const Color(0xFFF8F9FB),
    contentPadding: const EdgeInsets.symmetric(horizontal: 16, vertical: 18),
    counterText: '',
    enabledBorder: OutlineInputBorder(
      borderRadius: BorderRadius.circular(14),
      borderSide: const BorderSide(color: _line),
    ),
    focusedBorder: OutlineInputBorder(
      borderRadius: BorderRadius.circular(14),
      borderSide: const BorderSide(color: kNavy, width: 1.5),
    ),
  );

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: Colors.white,
      body: SafeArea(
        child: Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.symmetric(horizontal: 24, vertical: 32),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 420),
              child: AutofillGroup(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    // The logo pops in, then the words and the form rise one after
                    // another (user, 2026-12-20).
                    const Reveal(
                      scale: 0.85,
                      offset: 0,
                      child: Center(child: Image(image: AssetImage('images/companylogo.png'), height: 72)),
                    ),
                    const SizedBox(height: 28),
                    const Reveal(
                      index: 1,
                      child: Text(
                        'Canaan Captain',
                        textAlign: TextAlign.center,
                        style: TextStyle(fontSize: 26, fontWeight: FontWeight.w700, color: kNavy),
                      ),
                    ),
                    const SizedBox(height: 6),
                    Reveal(
                      index: 2,
                      child: Text(
                        tr('Log in with your phone number'),
                        textAlign: TextAlign.center,
                        style: TextStyle(fontSize: 14.5, color: _muted),
                      ),
                    ),
                    const SizedBox(height: 32),
                    Reveal(
                      index: 3,
                      child: Shaker(
                        key: _shaker,
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          children: [
                            TextField(
                              key: const Key('login-phone'),
                              controller: _phone,
                              enabled: !_busy,
                              keyboardType: TextInputType.phone,
                              textInputAction: TextInputAction.next,
                              autofillHints: const [AutofillHints.telephoneNumberNational],
                              inputFormatters: [FilteringTextInputFormatter.digitsOnly],
                              maxLength: 10,
                              style: TextStyle(fontSize: 16, color: kNavy, letterSpacing: notEnglish ? 0 : 0.5),
                              decoration: _field(
                                tr('Phone number'),
                                prefix: const Padding(
                                  padding: EdgeInsets.only(left: 16, right: 8),
                                  child: Text(
                                    '+91',
                                    style: TextStyle(fontSize: 16, color: _muted, fontWeight: FontWeight.w500),
                                  ),
                                ),
                              ).copyWith(prefixIconConstraints: const BoxConstraints(minWidth: 0, minHeight: 0)),
                              onSubmitted: (_) => _passwordFocus.requestFocus(),
                            ),
                            const SizedBox(height: 16),
                            TextField(
                              key: const Key('login-password'),
                              controller: _password,
                              focusNode: _passwordFocus,
                              enabled: !_busy,
                              obscureText: _hidden,
                              textInputAction: TextInputAction.done,
                              autofillHints: const [AutofillHints.password],
                              style: const TextStyle(fontSize: 16, color: kNavy),
                              decoration: _field(
                                tr('Password'),
                                suffix: IconButton(
                                  tooltip: _hidden ? tr('Show password') : tr('Hide password'),
                                  icon: Swap(
                                    alignment: Alignment.center,
                                    child: Icon(
                                      _hidden ? Icons.visibility_outlined : Icons.visibility_off_outlined,
                                      key: ValueKey(_hidden),
                                      color: _muted,
                                    ),
                                  ),
                                  onPressed: () => setState(() => _hidden = !_hidden),
                                ),
                              ),
                              onSubmitted: (_) => _submit(),
                            ),
                          ],
                        ),
                      ),
                    ),
                    SmoothSize(
                      child: _error == null
                          ? const SizedBox(width: double.infinity)
                          : Reveal(
                              key: ValueKey(_error),
                              offset: 6,
                              child: Padding(
                                padding: const EdgeInsets.only(top: 14),
                                child: Row(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    const Icon(Icons.error_outline, size: 18, color: _danger),
                                    const SizedBox(width: 8),
                                    Expanded(
                                      child: Text(
                                        _error!,
                                        style: const TextStyle(fontSize: 13.5, color: _danger, height: 1.35),
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                            ),
                    ),
                    const SizedBox(height: 24),
                    Reveal(
                      index: 4,
                      child: Pressable(
                        enabled: !_busy,
                        child: SizedBox(
                          height: 54,
                          child: FilledButton(
                            key: const Key('login-submit'),
                            onPressed: _busy ? null : _submit,
                            style: FilledButton.styleFrom(
                              backgroundColor: kNavy,
                              disabledBackgroundColor: kNavy.withValues(alpha: 0.7),
                              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
                            ),
                            child: Swap(
                              alignment: Alignment.center,
                              child: _busy
                                  ? const SizedBox(
                                      key: ValueKey('busy'),
                                      width: 22,
                                      height: 22,
                                      child: CircularProgressIndicator(strokeWidth: 2.4, color: Colors.white),
                                    )
                                  : Text(
                                      tr('Log In'),
                                      key: const ValueKey('login'),
                                      style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600, color: Colors.white),
                                    ),
                            ),
                          ),
                        ),
                      ),
                    ),
                    const SizedBox(height: 28),
                    Text(
                      tr('Forgot password? Ask the office to reset it.'),
                      textAlign: TextAlign.center,
                      style: TextStyle(fontSize: 13, color: _muted),
                    ),
                    if (!kUseBackend) ...[
                      const SizedBox(height: 8),
                      Text(
                        tr('Demo mode: not connected to the ERP'),
                        textAlign: TextAlign.center,
                        style: TextStyle(fontSize: 12, color: _muted),
                      ),
                    ],
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
