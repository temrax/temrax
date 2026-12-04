// Proof-only keeper for one macOS job with file output, in the record form of the Linux keeper.
//   keeper <generation folder> <token> <mode> <timeout ms> <client coalition> <cwd> <program> [args]
// mode "coalition": started by launchd in a fresh resource coalition, which every descendant joins
//   at fork and no unprivileged process can leave. The end needs the root's wait status, EOF and a
//   coalition that holds the keeper alone; abort kills every other member.
// mode "group": the baseline without launchd. The end needs the root's wait status, no child left
//   and EOF; abort kills the root's process group.
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <libproc.h>
#include <limits.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/proc_info.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

enum { unique_flavor = 17, coalition_flavor = 20 }; // XNU sys/proc_info.h
struct unique_info {
  uint8_t uuid[16];
  uint64_t uniqueid;
  uint64_t puniqueid;
  int32_t idversion;
  uint32_t reserved2;
  uint64_t reserved3;
  uint64_t reserved4;
};
typedef int (*usage_call)(uint64_t, void *, size_t);

static const char *token;
static char boot[64];
static int folder_fd;
static int coalition_mode;
static uint64_t coalition;
static usage_call usage;
static uint64_t root_unique;

static void fail(void) { _exit(125); }
static void checked(int okay) {
  if (!okay) fail();
}

static void write_all(int fd, const char *bytes, size_t size) {
  while (size) {
    ssize_t count = write(fd, bytes, size);
    if (count < 0 && errno == EINTR) continue;
    checked(count > 0);
    bytes += count;
    size -= (size_t)count;
  }
}
// Publishes a record once: link is exclusive, so a record never changes after it appears.
static void publish(const char *name, const char *text) {
  char temporary[100];
  checked(snprintf(temporary, sizeof temporary, ".%s-%ld", name, (long)getpid()) > 0);
  int fd = open(temporary, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
  checked(fd >= 0);
  write_all(fd, text, strlen(text));
  checked(fsync(fd) == 0);
  checked(close(fd) == 0);
  checked(link(temporary, name) == 0);
  checked(unlink(temporary) == 0);
  checked(fsync(folder_fd) == 0);
}
static uint64_t unique_id(pid_t pid) {
  union {
    struct unique_info value;
    char room[256];
  } info;
  memset(&info, 0, sizeof info);
  checked(proc_pidinfo(pid, unique_flavor, 0, &info, sizeof info) > 0);
  return info.value.uniqueid;
}
static uint64_t coalition_of(pid_t pid, int *gone) {
  uint64_t ids[16];
  memset(ids, 0, sizeof ids);
  if (proc_pidinfo(pid, coalition_flavor, 0, ids, sizeof ids) <= 0) {
    *gone = errno == ESRCH;
    return 0;
  }
  *gone = 0;
  return ids[0];
}
static void record_identity(const char *name, pid_t pid, uint64_t unique) {
  char text[200];
  snprintf(text, sizeof text, "%s\n%ld\n%s:%llu", token, (long)pid, boot,
           (unsigned long long)unique);
  publish(name, text);
}
// Members of this keeper's coalition, the keeper included, from the kernel's own counters.
static uint64_t members(uint64_t *started, uint64_t *exited) {
  uint64_t fields[128];
  memset(fields, 0, sizeof fields);
  checked(usage(coalition, fields, sizeof fields) == 0);
  checked(fields[0] >= fields[1]);
  *started = fields[0];
  *exited = fields[1];
  return fields[0] - fields[1];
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
// Kills every other member of the coalition. A member is identified by the coalition the kernel
// reports for its PID right before the signal.
static void kill_members(void) {
  int count = proc_listallpids(NULL, 0);
  checked(count > 0);
  int room = count + 512;
  pid_t *pids = calloc((size_t)room, sizeof *pids);
  checked(pids != NULL);
  count = proc_listallpids(pids, room * (int)sizeof *pids);
  checked(count > 0);
  for (int i = 0; i < count; i++) {
    int gone;
    if (pids[i] <= 1 || pids[i] == getpid()) continue;
    if (coalition_of(pids[i], &gone) == coalition)
      checked(kill(pids[i], SIGKILL) == 0 || errno == ESRCH);
  }
  free(pids);
}
static int reap_children(pid_t root, int *root_exit, int *root_reaped) {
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
    return 1;
  }
}
static void workload(int output[2], int gate[2], const char *cwd, char **command) {
  close(output[0]);
  close(gate[1]);
  checked(setsid() >= 0);
  char permission = 0;
  ssize_t count;
  do {
    count = read(gate[0], &permission, 1);
  } while (count < 0 && errno == EINTR);
  if (count != 1 || permission != 'G') _exit(125);
  checked(chdir(cwd) == 0);
  int input = open("/dev/null", O_RDONLY);
  checked(input >= 0 && dup2(input, 0) == 0);
  checked(dup2(output[1], 1) == 1 && dup2(output[1], 2) == 2);
  for (int fd = 3; fd < 1024; fd++) close(fd);
  signal(SIGPIPE, SIG_DFL);
  execv(command[0], command);
  _exit(127);
}
static void supervise(pid_t root, int reader, long long deadline) {
  int log = open("output", O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
  int eof = 0, empty = 0, alone = !coalition_mode, root_exit = 125, root_reaped = 0;
  int incomplete = log < 0;
  uint64_t started = 0, exited = 0;
  checked(fcntl(reader, F_SETFL, O_NONBLOCK) == 0);
  while (!root_reaped || !empty || !eof || !alone) {
    if (stopping() || milliseconds() >= deadline) {
      if (coalition_mode) kill_members();
      else if (kill(-root, SIGKILL) != 0) checked(errno == ESRCH || errno == EPERM);
    }
    empty = reap_children(root, &root_exit, &root_reaped);
    for (int turn = 0; turn < 16 && !eof; turn++) {
      char bytes[32768];
      ssize_t count = read(reader, bytes, sizeof bytes);
      if (count > 0) {
        if (!incomplete && write(log, bytes, (size_t)count) != count) incomplete = 1;
      } else if (count == 0) {
        eof = 1;
      } else if (errno == EAGAIN) {
        break;
      } else if (errno != EINTR) {
        publish("read-error", token);
        fail();
      }
    }
    if (coalition_mode) alone = members(&started, &exited) == 1;
    if (!root_reaped || !empty || !eof || !alone) {
      struct timespec pause = {0, 10000000};
      nanosleep(&pause, NULL);
    }
  }
  if (log >= 0 && (fsync(log) != 0 || close(log) != 0)) incomplete = 1;
  close(reader);
  char receipt[400];
  snprintf(receipt, sizeof receipt, "%s\n%ld\n%s:%llu\n%d\n%s\n%llu\n%llu", token, (long)root, boot,
           (unsigned long long)root_unique, root_exit,
           incomplete ? "incomplete" : "complete", (unsigned long long)started,
           (unsigned long long)exited);
  publish("receipt", receipt);
}
static void close_on_exec(int fd) { checked(fcntl(fd, F_SETFD, FD_CLOEXEC) == 0); }
int main(int argc, char **argv) {
  if (argc < 8) return 2;
  token = argv[2];
  coalition_mode = strcmp(argv[3], "coalition") == 0;
  checked(coalition_mode || strcmp(argv[3], "group") == 0);
  char *end;
  long long timeout = strtoll(argv[4], &end, 10);
  checked(*end == 0 && timeout > 0 && timeout <= 2147483647);
  unsigned long long client = strtoull(argv[5], &end, 10);
  checked(*end == 0);
  checked(chdir(argv[1]) == 0);
  folder_fd = open(".", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  checked(folder_fd >= 0);
  size_t size = sizeof boot - 1;
  checked(sysctlbyname("kern.bootsessionuuid", boot, &size, NULL, 0) == 0);
  boot[sizeof boot - 1] = 0;
  // Lower case: the identity then has the POSIX form <boot id>:<counter> the slots already read.
  for (char *c = boot; *c; c++)
    if (*c >= 'A' && *c <= 'Z') *c = (char)(*c - 'A' + 'a');
  // Explicitly prevent auto-reaping inherited through an ignored SIGCHLD disposition.
  struct sigaction action;
  memset(&action, 0, sizeof action);
  action.sa_handler = SIG_DFL;
  sigemptyset(&action.sa_mask);
  checked(sigaction(SIGCHLD, &action, NULL) == 0);
  signal(SIGPIPE, SIG_IGN);
  if (coalition_mode) {
    usage = (usage_call)dlsym(RTLD_DEFAULT, "coalition_info_resource_usage");
    int gone;
    coalition = coalition_of(getpid(), &gone);
    uint64_t started = 0, exited = 0;
    char text[200];
    snprintf(text, sizeof text, "%s\n%llu", token, (unsigned long long)coalition);
    // A coalition shared with the client or holding another process is no private container.
    if (!usage || coalition == 0 || coalition == client || members(&started, &exited) != 1) {
      publish("refused", text);
      return 3;
    }
    publish("coalition", text);
  }
  record_identity("keeper", getpid(), unique_id(getpid()));
  int output[2], gate[2];
  checked(pipe(output) == 0 && pipe(gate) == 0);
  close_on_exec(output[0]);
  close_on_exec(output[1]);
  close_on_exec(gate[0]);
  close_on_exec(gate[1]);
  long long deadline = milliseconds() + timeout;
  // The same deadline in wall-clock milliseconds, for an observer outside this process.
  struct timespec wall;
  checked(clock_gettime(CLOCK_REALTIME, &wall) == 0);
  char deadline_text[100];
  snprintf(deadline_text, sizeof deadline_text, "%s\n%lld", token,
           (long long)wall.tv_sec * 1000 + wall.tv_nsec / 1000000 + timeout);
  publish("deadline", deadline_text);
  pid_t root = fork();
  checked(root >= 0);
  if (root == 0) workload(output, gate, argv[6], &argv[7]);
  close(output[1]);
  close(gate[0]);
  root_unique = unique_id(root);
  record_identity("root", root, root_unique);
  if (!stopping()) {
    // EPIPE means the root exited before exec; its wait status still supplies the end.
    ssize_t sent;
    do {
      sent = write(gate[1], "G", 1);
    } while (sent < 0 && errno == EINTR);
    checked(sent == 1 || (sent < 0 && errno == EPIPE));
  }
  close(gate[1]);
  supervise(root, output[0], deadline);
  return 0;
}
