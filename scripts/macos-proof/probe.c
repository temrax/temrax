// Process facts on macOS for the supervision proof. It reads what the kernel reports to an
// unprivileged process of the same user and changes nothing. Each verb prints JSON lines.
#include <dlfcn.h>
#include <errno.h>
#include <libproc.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/event.h>
#include <sys/proc_info.h>
#include <sys/sysctl.h>
#include <sys/time.h>
#include <sys/types.h>
#include <unistd.h>

// Flavors and layouts of XNU's sys/proc_info.h, named here so the program builds whether or not
// the SDK exposes them: PROC_PIDUNIQIDENTIFIERINFO and PROC_PIDCOALITIONINFO.
enum { unique_flavor = 17, coalition_flavor = 20 };
struct unique_info {
  uint8_t uuid[16];
  uint64_t uniqueid;
  uint64_t puniqueid;
  int32_t idversion;
  uint32_t reserved2;
  uint64_t reserved3;
  uint64_t reserved4;
};
struct coalition_ids {
  uint64_t id[2]; // resource, jetsam
  uint64_t reserved[3];
};
// kqueue's "follow across forks" flag, deprecated by the SDK header since 10.5.
enum { track_flag = 0x00000001 };

static void info(pid_t pid) {
  struct proc_bsdinfo bsd;
  errno = 0;
  if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &bsd, sizeof bsd) != (int)sizeof bsd) {
    printf("{\"pid\":%d,\"error\":%d}\n", (int)pid, errno);
    return;
  }
  union {
    struct unique_info value;
    char room[256];
  } unique;
  memset(&unique, 0, sizeof unique);
  errno = 0;
  int unique_error = proc_pidinfo(pid, unique_flavor, 0, &unique, sizeof unique) > 0 ? 0 : errno;
  union {
    struct coalition_ids value;
    char room[256];
  } coalition;
  memset(&coalition, 0, sizeof coalition);
  errno = 0;
  int coalition_error =
      proc_pidinfo(pid, coalition_flavor, 0, &coalition, sizeof coalition) > 0 ? 0 : errno;
  errno = 0;
  pid_t session = getsid(pid);
  int session_error = session < 0 ? errno : 0;
  char name[sizeof bsd.pbi_comm + 1];
  size_t length = strnlen(bsd.pbi_comm, sizeof bsd.pbi_comm);
  for (size_t i = 0; i < length; i++) {
    char c = bsd.pbi_comm[i];
    name[i] = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ? c : '_';
  }
  name[length] = 0;
  printf("{\"pid\":%d,\"ppid\":%u,\"pgid\":%u,\"sid\":%d,\"sidError\":%d,\"uid\":%u,"
         "\"status\":%u,\"start\":\"%llu.%06llu\",\"uniqueid\":%llu,\"puniqueid\":%llu,"
         "\"uniqueError\":%d,\"coalition\":[%llu,%llu],\"coalitionError\":%d,\"comm\":\"%s\"}\n",
         (int)pid, bsd.pbi_ppid, bsd.pbi_pgid, (int)session, session_error, bsd.pbi_uid,
         bsd.pbi_status, (unsigned long long)bsd.pbi_start_tvsec,
         (unsigned long long)bsd.pbi_start_tvusec, (unsigned long long)unique.value.uniqueid,
         (unsigned long long)unique.value.puniqueid, unique_error,
         (unsigned long long)coalition.value.id[0], (unsigned long long)coalition.value.id[1],
         coalition_error, name);
}

static void every(void) {
  int count = proc_listallpids(NULL, 0);
  if (count <= 0) {
    printf("{\"listError\":%d}\n", errno);
    return;
  }
  int room = count + 256;
  pid_t *pids = calloc((size_t)room, sizeof *pids);
  if (!pids) exit(70);
  count = proc_listallpids(pids, room * (int)sizeof *pids);
  for (int i = 0; i < count; i++) info(pids[i]);
  free(pids);
}

// One registration per kqueue: a second EV_ADD of the same pid would modify the first.
static int registration(pid_t pid, unsigned int flags) {
  int queue = kqueue();
  if (queue < 0) return errno;
  struct kevent change, result;
  EV_SET(&change, pid, EVFILT_PROC, EV_ADD | EV_RECEIPT, flags, 0, NULL);
  struct timespec now = {0, 0};
  int count = kevent(queue, &change, 1, &result, 1, &now);
  int error = count < 0 ? errno : count == 1 && (result.flags & EV_ERROR) ? (int)result.data : -1;
  close(queue);
  return error;
}

static void track(pid_t pid) {
  printf("{\"pid\":%d,\"track\":%d,\"forkExit\":%d}\n", (int)pid, registration(pid, track_flag),
         registration(pid, NOTE_FORK | NOTE_EXIT));
}

// Reports every fork and exit event of `pid` for `milliseconds`.
static void watch(pid_t pid, long milliseconds) {
  int queue = kqueue();
  struct kevent change;
  EV_SET(&change, pid, EVFILT_PROC, EV_ADD, NOTE_FORK | NOTE_EXIT, 0, NULL);
  if (queue < 0 || kevent(queue, &change, 1, NULL, 0, NULL) < 0) {
    printf("{\"pid\":%d,\"watchError\":%d}\n", (int)pid, errno);
    return;
  }
  printf("{\"pid\":%d,\"watching\":true}\n", (int)pid);
  fflush(stdout);
  struct timeval start, now;
  gettimeofday(&start, NULL);
  for (;;) {
    gettimeofday(&now, NULL);
    long spent = (now.tv_sec - start.tv_sec) * 1000 + (now.tv_usec - start.tv_usec) / 1000;
    if (spent >= milliseconds) break;
    long left = milliseconds - spent;
    struct timespec wait = {left / 1000, (left % 1000) * 1000000};
    struct kevent event;
    int count = kevent(queue, NULL, 0, &event, 1, &wait);
    if (count < 0) {
      if (errno == EINTR) continue;
      printf("{\"pid\":%d,\"eventError\":%d}\n", (int)pid, errno);
      break;
    }
    if (count == 0) break;
    printf("{\"pid\":%d,\"fork\":%s,\"exit\":%s,\"data\":%lld}\n", (int)pid,
           event.fflags & NOTE_FORK ? "true" : "false", event.fflags & NOTE_EXIT ? "true" : "false",
           (long long)event.data);
    fflush(stdout);
    if (event.fflags & NOTE_EXIT) break;
  }
  close(queue);
}

// The resource usage of a coalition through libsystem_kernel, if the symbol is exported.
static void usage(unsigned long long id) {
  typedef int (*usage_call)(uint64_t, void *, size_t);
  usage_call call = (usage_call)dlsym(RTLD_DEFAULT, "coalition_info_resource_usage");
  if (!call) {
    printf("{\"coalition\":%llu,\"symbol\":false}\n", id);
    return;
  }
  uint64_t fields[128];
  memset(fields, 0, sizeof fields);
  errno = 0;
  int result = call(id, fields, sizeof fields);
  printf("{\"coalition\":%llu,\"symbol\":true,\"result\":%d,\"error\":%d,\"tasksStarted\":%llu,"
         "\"tasksExited\":%llu,\"timeNonempty\":%llu}\n",
         id, result, result == 0 ? 0 : errno, (unsigned long long)fields[0],
         (unsigned long long)fields[1], (unsigned long long)fields[2]);
}

static void boot(void) {
  char text[128];
  size_t size = sizeof text;
  if (sysctlbyname("kern.bootsessionuuid", text, &size, NULL, 0) != 0) {
    printf("{\"bootError\":%d}\n", errno);
    return;
  }
  text[sizeof text - 1] = 0;
  printf("{\"bootSession\":\"%s\"}\n", text);
}

int main(int argc, char **argv) {
  if (argc >= 3 && strcmp(argv[1], "info") == 0) {
    for (int i = 2; i < argc; i++) info((pid_t)atoi(argv[i]));
  } else if (argc == 2 && strcmp(argv[1], "all") == 0) {
    every();
  } else if (argc == 3 && strcmp(argv[1], "track") == 0) {
    track((pid_t)atoi(argv[2]));
  } else if (argc == 4 && strcmp(argv[1], "watch") == 0) {
    watch((pid_t)atoi(argv[2]), atol(argv[3]));
  } else if (argc == 3 && strcmp(argv[1], "usage") == 0) {
    usage(strtoull(argv[2], NULL, 10));
  } else if (argc == 2 && strcmp(argv[1], "boot") == 0) {
    boot();
  } else {
    return 2;
  }
  return 0;
}
