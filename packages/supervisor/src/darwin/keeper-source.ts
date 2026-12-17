// Build input only. The installed adapter selects the signed binary by architecture.
import { declarations, records, supervision, launch } from '../posix/keeper-source.ts';

export const darwinKeeperSource = String.raw`
#include <dlfcn.h>
#include <libproc.h>
#include <stdint.h>
#include <sys/socket.h>
#include <sys/sysctl.h>
#include <sys/un.h>
#include <arpa/inet.h>
${declarations('darwin')}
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


static uint64_t coalition;
static usage_call usage;
static char **workload_environment;

static unsigned long long number(const char *text) {
    checked(text[0] >= '1' && text[0] <= '9');
    errno = 0;
    char *end;
    unsigned long long value = strtoull(text, &end, 10);
    checked(errno == 0 && *end == 0);
    return value;
}

static unsigned long long identity(pid_t pid) {
    union { struct unique_info value; char room[256]; } info = {0};
    errno = 0;
    int bytes = proc_pidinfo(pid, unique_flavor, 0, &info, sizeof info);
    if (bytes <= 0 && errno == ESRCH) return 0;
    checked(bytes >= (int)sizeof info.value && info.value.uniqueid != 0);
    return info.value.uniqueid;
}
static unsigned long long birth(pid_t pid) {
    unsigned long long id = identity(pid);
    checked(id != 0);
    return id;
}
${records}
static uint64_t coalition_of(pid_t pid) {
    uint64_t ids[16] = {0};
    int bytes = proc_pidinfo(pid, coalition_flavor, 0, ids, sizeof ids);
    return bytes >= (int)sizeof ids[0] ? ids[0] : 0;
}
// An absent coalition is evidence only for a later query on the same boot.
static uint64_t members(uint64_t id, int allow_absent) {
    uint64_t fields[128] = {0};
    errno = 0;
    int result = usage(id, fields, sizeof fields);
    if (allow_absent && result == -1 && errno == ESRCH) return 0;
    checked(result == 0 && fields[0] > 0 && fields[0] >= fields[1]);
    return fields[0] - fields[1];
}
static int alone(void) {
    checked(coalition != 0 && coalition_of(getpid()) == coalition);
    uint64_t count = members(coalition, 0);
    checked(count > 0);
    return count == 1;
}

// Kills every other member of the coalition. A member is identified by the coalition the kernel
// reports for its PID right before the signal.
static void kill_children(void) {
  checked(coalition != 0 && coalition_of(getpid()) == coalition);
  int count = proc_listallpids(NULL, 0);
  checked(count > 0);
  checked(count <= INT_MAX / (int)sizeof(pid_t) - 512);
  int room = count + 512;
  pid_t *pids = calloc((size_t)room, sizeof *pids);
  checked(pids != NULL);
  count = proc_listallpids(pids, room * (int)sizeof *pids);
  checked(count > 0);
  for (int i = 0; i < count; i++) {
    if (pids[i] <= 1 || pids[i] == getpid()) continue;
    if (coalition_of(pids[i]) == coalition)
      checked(kill(pids[i], SIGKILL) == 0 || errno == ESRCH);
  }
  free(pids);
}

${supervision('darwin')}
// Only the per-job socket path, generation, time limit and coalition are passed by launchd.
// The client creates the socket inside a fresh private directory. No command or input file.
static void channel(const char *path, int descriptor) {
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    checked(fd > 2);
    struct sockaddr_un address = {0};
    address.sun_family = AF_UNIX;
    address.sun_len = sizeof address;
    checked(strlen(path) < sizeof address.sun_path);
    strcpy(address.sun_path, path);
    checked(connect(fd, (struct sockaddr *)&address, sizeof address) == 0);
    uid_t uid;
    gid_t gid;
    checked(getpeereid(fd, &uid, &gid) == 0 && uid == geteuid());
    char prefix[38];
    checked(snprintf(prefix, sizeof prefix, "%s%d", token, descriptor) == 37);
    write_all(fd, prefix, 37);
    checked(dup2(fd, descriptor) == descriptor);
    close(fd);
}
static void receive_exact(void *buffer, size_t size) {
    char *next = buffer;
    while (size) {
        ssize_t count = read(STDIN_FILENO, next, size);
        if (count < 0 && errno == EINTR) continue;
        checked(count > 0);
        next += count;
        size -= (size_t)count;
    }
}

// Big-endian byte length, NUL-separated environment terminated by an empty field,
// then directory, executable and arguments, each terminated by NUL. Input follows.
static char **receive_command(void) {
    uint32_t size;
    receive_exact(&size, sizeof size);
    size = ntohl(size);
    checked(size > 0 && size <= ARG_MAX);
    char *frame = malloc(size);
    checked(frame != NULL);
    receive_exact(frame, size);
    checked(frame[size - 1] == 0);
    char **fields = calloc((size_t)size + 1, sizeof *fields);
    checked(fields != NULL);
    size_t n = 0;
    for (char *p = frame; p < frame + size; p += strlen(p) + 1) fields[n++] = p;
    size_t separator = 0;
    while (separator < n && fields[separator][0]) {
        char *equal = strchr(fields[separator], '=');
        checked(equal && equal != fields[separator]);
        separator++;
    }
    checked(separator + 2 < n);
    fields[separator] = NULL;
    workload_environment = fields;
    char **command = fields + separator + 1;
    checked(command[0][0] == '/' && command[1][0] == '/');
    return command;
}

static int start(char **command, long long timeout) {
    int output[2], errors[2], gate[2];
    checked(pipe(output) == 0 && pipe(errors) == 0 && pipe(gate) == 0);
${launch('darwin')}

int main(int argc, char **args) {
    if (argc < 2) return 2;
    size_t size = sizeof boot - 1;
    checked(sysctlbyname("kern.bootsessionuuid", boot, &size, NULL, 0) == 0);
    checked(strlen(boot) == 36);
    for (char *c = boot; *c; c++)
        if (*c >= 'A' && *c <= 'Z') *c = (char)(*c - 'A' + 'a');
    if (argc == 3 && !strcmp(args[1], "identity")) {
        unsigned long long pid = number(args[2]);
        checked(pid <= INT_MAX);
        unsigned long long id = identity((pid_t)pid);
        if (!id) return 3;
        printf("%s:%llu", boot, id);
        return 0;
    }
    usage = (usage_call)dlsym(RTLD_DEFAULT, "coalition_info_resource_usage");
    checked(usage != NULL);
    coalition = coalition_of(getpid());
    checked(coalition != 0);
    if (argc == 2 && !strcmp(args[1], "check")) {
        // The calling process and this fresh child must be counted together.
        pid_t parent = getppid();
        checked(parent > 1 && coalition_of(parent) == coalition && members(coalition, 0) >= 2);
        printf("%s:%llu\n%llu", boot, birth(getpid()), (unsigned long long)coalition);
        return 0;
    }
    if (argc == 4 && !strcmp(args[1], "empty")) {
        checked(!strcmp(args[2], boot));
        uint64_t id = number(args[3]);
        checked(id != coalition);
        return members(id, 1) == 0 ? 0 : 4;
    }
    if (argc != 7 || strcmp(args[1], "run")) return 2;
    token = args[3];
    checked(strlen(token) == 36);
    streaming = strncmp(args[4], "stream:", 7) == 0;
    unsigned long long timeout = number(args[4] + (streaming ? 7 : 0));
    checked(timeout <= INT_MAX);
    if (coalition == number(args[5]) || !alone()) return 5;
    checked(chdir(args[2]) == 0);
    folder_fd = open(".", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    checked(folder_fd > 2);
    checked(signal(SIGCHLD, SIG_DFL) != SIG_ERR && signal(SIGPIPE, SIG_IGN) != SIG_ERR);
    // A stalled or lost client during the handshake must not strand a running job.
    alarm(15);
    channel(args[6], STDIN_FILENO);
    if (streaming) {
        channel(args[6], STDOUT_FILENO);
        channel(args[6], STDERR_FILENO);
    }
    char **command = receive_command();
    alarm(0);
    checked(alone());
    unsigned long long keeper = birth(getpid());
    char record[200];
    snprintf(record, sizeof record, "%s\n%s:%llu\n%llu", token, boot, keeper,
             (unsigned long long)coalition);
    publish("coalition", record);
    record_identity("keeper", getpid(), keeper);
    return start(command, (long long)timeout);
}
`;
