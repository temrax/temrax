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
        // Positive control: observe our own temporary non-activating panel by window number.
        NSPanel *panel = [[NSPanel alloc] initWithContentRect:NSMakeRect(40, 80, 32, 32)
            styleMask:NSWindowStyleMaskNonactivatingPanel backing:NSBackingStoreBuffered defer:NO];
        [panel orderFrontRegardless];
        usleep(150000);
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
                NSArray *centers = [NSRunningApplication
                    runningApplicationsWithBundleIdentifier:@"com.apple.notificationcenterui"];
                if (centers.count) active++;
                for (NSDictionary *w in list) {
                    pid_t pid = [w[(__bridge NSString *)kCGWindowOwnerPID] intValue];
                    for (NSRunningApplication *app in centers)
                        if (app.processIdentifier == pid)
                            [seen addObject:w[(__bridge NSString *)kCGWindowNumber]];
                }
                if (samples++ == 0) {
                    baseline = (int)seen.count;
                    puts("ready");
                    fflush(stdout);
                }
            }
        } while (poll(&stop, 1, 100) == 0);
        printf("{\"panelSeen\":%d,\"samples\":%d,\"unavailable\":%d,\"centerActive\":%d,"
               "\"baseline\":%d,\"newWindows\":%d}\n",
               control, samples, unavailable, active, baseline, (int)seen.count - baseline);
    }
    return 0;
}
