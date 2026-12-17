// Output counts only. Never request screen capture, read titles or save images.
#import <Cocoa/Cocoa.h>
#include <poll.h>
#include <stdio.h>
#include <unistd.h>

static NSArray *windows(void) {
    return CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly,
                                                       kCGNullWindowID));
}

int main(void) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        [NSApp finishLaunching];
        // Session flags only. A locked desktop can hide both the panel and notices.
        NSDictionary *session = CFBridgingRelease(CGSessionCopyCurrentDictionary());
        NSNumber *console = session[(__bridge NSString *)kCGSessionOnConsoleKey];
        NSNumber *login = session[(__bridge NSString *)kCGSessionLoginDoneKey];
        NSNumber *locked = session[@"CGSSessionScreenIsLocked"];
        // Positive control: observe our own temporary non-activating panel by window number.
        NSPanel *panel = [[NSPanel alloc] initWithContentRect:NSMakeRect(40, 80, 32, 32)
            styleMask:NSWindowStyleMaskNonactivatingPanel backing:NSBackingStoreBuffered defer:NO];
        [panel orderFrontRegardless];
        [panel display];
        [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.5]];
        int control = 0;
        for (NSDictionary *w in windows())
            if ([w[(__bridge NSString *)kCGWindowNumber] integerValue] == panel.windowNumber)
                control = 1;
        [panel orderOut:nil];

        NSMutableSet *seen = [NSMutableSet set];
        int samples = 0, unavailable = 0, baseline = 0, active = 0;
        struct pollfd stop = { .fd = STDIN_FILENO, .events = POLLIN };
        do {
            @autoreleasepool {
                NSArray *list = windows();
                if (!list.count) unavailable++;
                NSMutableSet *centers = [NSMutableSet set];
                for (NSRunningApplication *app in NSWorkspace.sharedWorkspace.runningApplications) {
                    if ([app.bundleIdentifier isEqualToString:@"com.apple.notificationcenterui"] ||
                        [app.executableURL.lastPathComponent isEqualToString:@"NotificationCenter"])
                        [centers addObject:@(app.processIdentifier)];
                }
                if (centers.count) active++;
                for (NSDictionary *w in list) {
                    if ([centers containsObject:w[(__bridge NSString *)kCGWindowOwnerPID]])
                        [seen addObject:w[(__bridge NSString *)kCGWindowNumber]];
                }
                if (samples++ == 0) {
                    baseline = (int)seen.count;
                    puts("ready");
                    fflush(stdout);
                }
                // Let AppKit refresh the application list between samples.
                [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.1]];
            }
        } while (poll(&stop, 1, 0) == 0);
        printf("{\"onConsole\":%s,\"loginDone\":%s,\"lockFlag\":%s,",
               console ? (console.boolValue ? "true" : "false") : "null",
               login ? (login.boolValue ? "true" : "false") : "null",
               locked ? (locked.boolValue ? "true" : "false") : "null");
        printf("\"panelSeen\":%d,\"samples\":%d,\"unavailable\":%d,\"centerActive\":%d,"
               "\"baseline\":%d,\"newWindows\":%d}\n",
               control, samples, unavailable, active, baseline, (int)seen.count - baseline);
    }
    return 0;
}
