import 'package:pulseflow_bridge/pulseflow_bridge.dart';
import 'package:test/test.dart';

const String _proc = '''
3980927 63734 45067 3 0 329670 0
Name:	com.google.android.apps.messaging
State:	S
Tgid:	31701
VmPeak:	15923708 kB
VmSize:	15923708 kB
VmHWM:	  292332 kB
VmRSS:	  254936 kB
Threads:	55
''';

const String _meminfo = '''
Applications Memory Usage (in Kilobytes):
Uptime: 281069024 Realtime: 1907938144

** MEMINFO in pid 31701 [com.google.android.apps.messaging] **
                   Pss  Private  Private  SwapPss      Rss     Heap     Heap     Heap
                 Total    Dirty    Clean    Dirty    Total     Size    Alloc     Free
                ------   ------   ------   ------   ------   ------   ------   ------
  Native Heap    14800    14772        8       35    15912    23684    13459     6597
  Dalvik Heap     8641     8588        0      117     9368    11923     9891     2032
 Dalvik Other     4719     4544        0        4     5464
        Stack     1280     1280        0        0     1292
       Ashmem        9        0        0        0      528
        TOTAL   105668    54152    24408      324   252832    35607    23350     8629

 App Summary
                       Pss(KB)                        Rss(KB)
                        ------                         ------
           Java Heap:    30268                          42860
         Native Heap:    14772                          15912
                Code:    25444                         182968
               Stack:     1280                           1292
            Graphics:        0                              0
       Private Other:     6796
              System:    27108
             Unknown:                                    9800

           TOTAL PSS:   105668            TOTAL RSS:   252832       TOTAL SWAP PSS:      324

 Objects
               Views:        0         ViewRootImpl:        0
         AppContexts:        8           Activities:        0
''';

void main() {
  group('parseProc', () {
    test('reads statm and status in one combined sample', () {
      final ProcSnapshot? snapshot = parseProc(_proc);
      expect(snapshot, isNotNull);
      expect(snapshot!.residentBytes, 254936 * 1024);
      expect(snapshot.peakResidentBytes, 292332 * 1024);
      expect(snapshot.virtualBytes, 15923708 * 1024);
      expect(snapshot.threads, 55);
    });

    test('falls back to statm when status is unavailable', () {
      final ProcSnapshot? snapshot =
          parseProc('1000 500 100 3 0 500 0', pageSize: 4096);
      expect(snapshot!.residentBytes, 500 * 4096);
      expect(snapshot.threads, 0);
    });

    test('returns null on unparseable output', () {
      expect(parseProc('no such process'), isNull);
    });
  });

  group('parseMeminfo', () {
    test('reads the app summary, totals and object counts', () {
      final MeminfoSummary summary = parseMeminfo(_meminfo);
      expect(summary.totalPssKb, 105668);
      expect(summary.totalRssKb, 252832);
      expect(summary.kb('Native Heap'), 14772);
      expect(summary.kb('Java Heap'), 30268);
      expect(summary.kb('Graphics'), 0);
      expect(summary.kb('Private Other'), 6796);
      expect(summary.views, 0);
      expect(summary.activities, 0);
    });

    test('tolerates output without an app summary', () {
      final MeminfoSummary summary = parseMeminfo('No process found for: foo');
      expect(summary.totalPssKb, isNull);
      expect(summary.buckets, isEmpty);
    });
  });

  group('recentCrashLines', () {
    test('drops crashes older than the window, keeps fresh ones', () {
      final String buffer = '''
11-02 09:00:00.000  1000  1000 E AndroidRuntime: FATAL EXCEPTION: main
11-02 09:00:00.010  1000  1000 E AndroidRuntime: Process: com.example, PID: 1000
11-02 09:59:00.000  2000  2000 E AndroidRuntime: FATAL EXCEPTION: main
11-02 09:59:00.010  2000  2000 E AndroidRuntime: Process: com.example, PID: 2000
''';
      final List<String> kept = recentCrashLines(
        buffer,
        within: const Duration(minutes: 5),
        now: DateTime(2026, 11, 2, 10, 0, 0),
      );
      expect(kept, hasLength(2));
      expect(kept.last, contains('PID: 2000'));
    });

    test('keeps continuation lines without their own timestamp', () {
      final String buffer = '''
11-02 09:59:30.000  2000  2000 E AndroidRuntime: FATAL EXCEPTION: main
	at com.example.Main.run(Main.kt:12)
''';
      final List<String> kept = recentCrashLines(
        buffer,
        within: const Duration(minutes: 5),
        now: DateTime(2026, 11, 2, 10, 0, 0),
      );
      expect(kept, hasLength(2));
    });
  });

  group('growthMiBPerMinute', () {
    test('measures a linear ramp', () {
      final List<int> at = <int>[0, 10000, 20000, 30000, 40000, 50000, 60000];
      final List<double> rss = <double>[100, 110, 120, 130, 140, 150, 160];
      expect(growthMiBPerMinute(rss, at), closeTo(60, 0.001));
    });

    test('flat series has no trend', () {
      final List<int> at = <int>[0, 10000, 20000, 30000];
      final List<double> rss = <double>[120, 120, 120, 120];
      expect(growthMiBPerMinute(rss, at), 0);
    });

    test('needs at least two points spanning five seconds', () {
      expect(growthMiBPerMinute(<double>[100], <int>[0]), 0);
      expect(growthMiBPerMinute(<double>[100, 200], <int>[0, 2000]), 0);
    });
  });
}
