// Keep the record protocol, workload gate and stream draining identical on both hosts.
export function declarations(platform: 'linux' | 'darwin') {
  return String.raw`#include <sys/wait.h>
#include <sys/stat.h>
${platform === 'linux' ? '#include <sys/syscall.h>\n' : ''}#include <unistd.h>
#include <signal.h>
#include <fcntl.h>
#include <poll.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <limits.h>

static const char *token;
static char boot[80];
static int folder_fd;
static int streaming;

static void fail(void) { _exit(125); }
static void checked(int okay) { if (!okay) fail(); }

static void write_all(int fd, const char *bytes, size_t size) {
    while (size) {
        ssize_t count = write(fd, bytes, size);
        if (count < 0 && errno == EINTR) continue;
        checked(count > 0);
        bytes += count; size -= (size_t)count;
    }
}
static void publish(const char *name, const char *text) {
    char temporary[100];
    checked(snprintf(temporary, sizeof temporary, ".%s-%ld", name, (long)getpid()) > 0);
    int fd = open(temporary, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    checked(fd >= 0);
    write_all(fd, text, strlen(text));
    checked(fsync(fd) == 0);
    checked(close(fd) == 0);
    // link is exclusive, including against a concurrently sealed reservation.
    checked(link(temporary, name) == 0);
    checked(unlink(temporary) == 0);
    checked(fsync(folder_fd) == 0);
}
`;
}

export const records = String.raw`static void record_identity(const char *name, pid_t pid, unsigned long long ticks) {
    char text[256];
    snprintf(text, sizeof text, "%s\n%ld\n%s:%llu", token, (long)pid, boot, ticks);
    publish(name, text);
}
static long long milliseconds(void) {
    struct timespec now;
    checked(clock_gettime(CLOCK_MONOTONIC, &now) == 0);
    return (long long)now.tv_sec * 1000 + now.tv_nsec / 1000000;
}
static int stopping(void) {
    struct stat entry;
    if (stat("cancel", &entry) == 0) return 1;
    checked(errno == ENOENT);
    return 0;
}
`;

// macOS reaps only direct children. A detached descendant with closed pipes still blocks end.
export function supervision(platform: 'linux' | 'darwin') {
  return String.raw`static int reap_children(pid_t root, int *root_exit, int *root_reaped) {
    for (;;) {
        int status;
        pid_t child = waitpid(-1, &status, WNOHANG);
        if (child > 0) {
            if (child == root && !*root_reaped) {
                *root_exit = WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
                *root_reaped = 1;
            }
            continue;
        }
        if (child == 0) return 0;
        if (errno == EINTR) continue;
        checked(errno == ECHILD);
        return ${platform === 'darwin' ? '*root_reaped && alone()' : '1'};
    }
}
static void close_extra_descriptors(void) {
#ifdef SYS_close_range
    if (syscall(SYS_close_range, 3U, ~0U, 0) == 0) return;
#endif
    long limit = sysconf(_SC_OPEN_MAX);
    checked(limit > 0);
    for (int fd = 3; fd < limit; fd++) close(fd);
}
static void workload(int output[2], int errors[2], int gate[2], const char *cwd, char **command) {
    close(output[0]); close(errors[0]); close(gate[1]);
    checked(setsid() >= 0);
    char permission = 0;
    ssize_t count;
    do { count = read(gate[0], &permission, 1); } while (count < 0 && errno == EINTR);
    if (count != 1 || permission != 'G') _exit(125);
    checked(chdir(cwd) == 0);
    if (!streaming) {
        int input = open("/dev/null", O_RDONLY);
        checked(input >= 0 && dup2(input, 0) == 0);
    }
    checked(dup2(output[1], 1) == 1 && dup2(streaming ? errors[1] : output[1], 2) == 2);
    close_extra_descriptors();
    signal(SIGPIPE, SIG_DFL);
    ${platform === 'darwin' ? 'execve(command[0], command, workload_environment);' : 'execv(command[0], command);'}
    _exit(127);
}
// One workload stream: the bytes read from it and not yet taken by its destination are held.
struct drain {
    int reader, destination, eof, incomplete;
    unsigned long long lost;
    char held[32768];
    size_t start, length;
};
// Hands the held bytes to the destination. A full destination (EAGAIN) keeps them while the keeper
// is patient and answers 1: the keeper then reads no more from this stream, so the workload waits
// too (back-pressure). Any other failed write, or a full destination after a stop or the deadline,
// marks the stream incomplete and counts the bytes as lost.
static int deliver(struct drain *pipe, int patient) {
    while (pipe->length > 0 && !pipe->incomplete) {
        ssize_t written = write(pipe->destination, pipe->held + pipe->start, pipe->length);
        if (written > 0) {
            pipe->start += (size_t)written;
            pipe->length -= (size_t)written;
        } else if (written < 0 && errno == EINTR) continue;
        else if (written < 0 && errno == EAGAIN && patient) return 1;
        else pipe->incomplete = 1;
    }
    pipe->lost += (unsigned long long)pipe->length;
    pipe->start = pipe->length = 0;
    return 0;
}
static void drain_turn(struct drain *pipe, int patient) {
    for (int turn = 0; turn < 16; turn++) {
        if (deliver(pipe, patient) || pipe->eof) return;
        ssize_t count = read(pipe->reader, pipe->held, sizeof pipe->held);
        if (count > 0) pipe->length = (size_t)count;
        else if (count == 0) pipe->eof = 1;
        else if (errno == EAGAIN) return;
        else if (errno != EINTR) { publish("read-error", token); fail(); }
    }
    deliver(pipe, patient);
}
static int draining(const struct drain pipes[2]) {
    return !pipes[0].eof || !pipes[1].eof || pipes[0].length || pipes[1].length;
}
static void supervise(pid_t root, unsigned long long ticks, int reader, int errors, long long deadline) {
    int log = streaming ? STDOUT_FILENO : open("output", O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    static struct drain pipes[2];
    pipes[0].reader = reader; pipes[0].destination = log; pipes[0].incomplete = log < 0;
    pipes[1].reader = errors; pipes[1].destination = STDERR_FILENO;
    int empty = 0, root_exit = 125, root_reaped = 0, patient = 1;
    for (int i = 0; i < 2; i++) {
        checked(fcntl(pipes[i].reader, F_SETFL, O_NONBLOCK) == 0);
        // A lost/stalled consumer must not prevent cancellation and confirmed end: the keeper
        // never blocks on a write, and waits for a full consumer only until a stop or the deadline.
        if (streaming) checked(fcntl(pipes[i].destination, F_SETFL, O_NONBLOCK) == 0);
    }
    while (!empty || draining(pipes)) {
        if (stopping() || milliseconds() >= deadline) { kill_children(); patient = 0; }
        empty = reap_children(root, &root_exit, &root_reaped);
        for (int i = 0; i < 2; i++) drain_turn(&pipes[i], patient);
        if (!empty || draining(pipes)) {
            // Wait at most 10 ms for a held stream's destination to take bytes or for a stream to
            // bring bytes; then stop, deadline and the tree are checked again.
            struct pollfd waits[2];
            nfds_t count = 0;
            for (int i = 0; i < 2; i++) {
                if (pipes[i].length) waits[count++] = (struct pollfd){pipes[i].destination, POLLOUT, 0};
                else if (!pipes[i].eof) waits[count++] = (struct pollfd){pipes[i].reader, POLLIN, 0};
            }
            if (poll(waits, count, 10) < 0) checked(errno == EINTR);
        }
    }
    if (!streaming && log >= 0) {
        if (fsync(log) != 0) pipes[0].incomplete = 1;
        if (close(log) != 0) pipes[0].incomplete = 1;
    }
    close(reader); close(errors);
    char receipt[400];
    snprintf(receipt, sizeof receipt, "%s\n%ld\n%s:%llu\n%d\n%s\n%llu",
             token, (long)root, boot, ticks, root_exit,
             pipes[0].incomplete || pipes[1].incomplete ? "incomplete" : "complete",
             pipes[0].lost + pipes[1].lost);
    publish("receipt", receipt);
}
`;
}

export function launch(platform: 'linux' | 'darwin') {
  return String.raw`    long long deadline = milliseconds() + timeout;
    pid_t root = fork();
    checked(root >= 0);
    if (root == 0) workload(output, errors, gate, ${platform === 'linux' ? 'argv[4], &argv[5]' : 'command[0], &command[1]'});
    close(output[1]); close(errors[1]); close(gate[0]);
    unsigned long long ticks = birth(root);
    ${platform === 'darwin' ? 'checked(coalition_of(root) == coalition && members(coalition, 0) >= 2);\n    ' : ''}record_identity("root", root, ticks);
    if (!stopping()) {
        // EPIPE means the root exited before exec; its wait result still supplies the end.
        ssize_t sent;
        do { sent = write(gate[1], "G", 1); } while (sent < 0 && errno == EINTR);
        checked(sent == 1 || (sent < 0 && errno == EPIPE));
    }
    close(gate[1]);
    supervise(root, ticks, output[0], errors[0], deadline);
    return 0;
}
`;
}

// Source-only native boundary: no workload runs before subreaper setup and exclusive binding.
export const keeperSource = String.raw`
#define _GNU_SOURCE
#include <sys/prctl.h>
${declarations('linux')}static unsigned long long birth(pid_t pid) {
    char path[80], line[8192];
    snprintf(path, sizeof path, "/proc/%ld/stat", (long)pid);
    FILE *input = fopen(path, "r");
    checked(input != NULL);
    checked(fgets(line, sizeof line, input) != NULL);
    checked(fclose(input) == 0);
    char *tail = strrchr(line, ')');
    checked(tail && tail[1] == ' ');
    char *save = NULL;
    char *field = strtok_r(tail + 2, " ", &save);
    for (int number = 3; number < 22 && field; number++) field = strtok_r(NULL, " ", &save);
    checked(field != NULL);
    char *end;
    unsigned long long ticks = strtoull(field, &end, 10);
    checked(end != field && (*end == 0 || *end == '\n'));
    return ticks;
}
${records}static void kill_children(void) {
    char path[100];
    snprintf(path, sizeof path, "/proc/self/task/%ld/children", (long)getpid());
    FILE *children = fopen(path, "r");
    checked(children != NULL);
    long pid;
    // No wait occurs during this enumeration: direct child identities cannot be reused.
    while (fscanf(children, "%ld", &pid) == 1) {
        checked(pid > 0 && pid <= INT_MAX);
        checked(kill((pid_t)pid, SIGKILL) == 0 || errno == ESRCH);
    }
    checked(!ferror(children));
    checked(fclose(children) == 0);
}
${supervision('linux')}int main(int argc, char **argv) {
    if (argc < 6) return 2;
    token = argv[2];
    char *end;
    streaming = strncmp(argv[3], "stream:", 7) == 0;
    long long timeout = strtoll(argv[3] + (streaming ? 7 : 0), &end, 10);
    checked(*end == 0 && timeout > 0 && timeout <= 2147483647);
    checked(chdir(argv[1]) == 0);
    folder_fd = open(".", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    checked(folder_fd >= 0);
    FILE *boot_file = fopen("/proc/sys/kernel/random/boot_id", "r");
    checked(boot_file && fgets(boot, sizeof boot, boot_file));
    checked(fclose(boot_file) == 0);
    boot[strcspn(boot, "\n")] = 0;
    // Explicitly prevent auto-reaping inherited through an ignored SIGCHLD disposition.
    struct sigaction action;
    memset(&action, 0, sizeof action);
    action.sa_handler = SIG_DFL;
    sigemptyset(&action.sa_mask);
    checked(sigaction(SIGCHLD, &action, NULL) == 0);
    signal(SIGPIPE, SIG_IGN);
    checked(prctl(PR_SET_CHILD_SUBREAPER, 1L, 0L, 0L, 0L) == 0);
    kill_children(); // Also require CONFIG_PROC_CHILDREN before any workload exists.
    record_identity("keeper", getpid(), birth(getpid()));
    int output[2], errors[2], gate[2];
    checked(pipe2(output, O_CLOEXEC) == 0 && pipe2(errors, O_CLOEXEC) == 0 && pipe2(gate, O_CLOEXEC) == 0);
${launch('linux')}`;
