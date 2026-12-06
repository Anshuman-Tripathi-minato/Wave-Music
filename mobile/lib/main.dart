// Wave Music mobile app.

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import 'src/screens/about_screen.dart';
import 'src/screens/calibration_screen.dart';
import 'src/screens/connected_screen.dart';
import 'src/screens/discover_screen.dart';
import 'src/screens/settings_screen.dart';
import 'src/theme.dart';
import 'src/wave_controller.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  SystemChrome.setSystemUIOverlayStyle(SystemUiOverlayStyle.light);
  final controller = WaveController();
  await controller.init();
  runApp(WaveApp(controller: controller));
}

class WaveApp extends StatelessWidget {
  final WaveController controller;
  const WaveApp({super.key, required this.controller});

  @override
  Widget build(BuildContext context) {
    return WaveScope(
      controller: controller,
      child: MaterialApp(
        title: 'Wave Music',
        debugShowCheckedModeBanner: false,
        theme: waveTheme(),
        home: ListenableBuilder(
          listenable: controller,
          builder: (context, _) => controller.joined ? const ConnectedScreen() : const DiscoverScreen(),
        ),
        routes: {
          '/calibration': (_) => const CalibrationScreen(),
          '/settings': (_) => const SettingsScreen(),
          '/about': (_) => const AboutScreen(),
        },
      ),
    );
  }
}
