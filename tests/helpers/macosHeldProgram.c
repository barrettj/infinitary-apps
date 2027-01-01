#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/event.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

static int failed(const char *step) {
  perror(step);
  return 1;
}

static int hold(const char *mark, long seconds) {
  int file = open(mark, O_RDONLY);
  if (file == -1) return errno == ENOENT ? 0 : failed("open hold mark");
  int queue = kqueue();
  if (queue == -1) return failed("open hold queue");

  struct kevent change;
  EV_SET(&change, file, EVFILT_VNODE, EV_ADD | EV_CLEAR,
         NOTE_WRITE | NOTE_EXTEND | NOTE_DELETE | NOTE_RENAME | NOTE_REVOKE, 0, NULL);
  if (kevent(queue, &change, 1, NULL, 0, NULL) == -1) return failed("watch hold mark");

  // Read after arming the watch in case the owner already released the mark.
  struct stat state;
  if (fstat(file, &state) == -1) return failed("read hold mark");
  if (state.st_size != 0 || state.st_nlink == 0) return 0;

  struct timespec limit = { .tv_sec = seconds };
  struct kevent event;
  int count = kevent(queue, NULL, 0, &event, 1, &limit);
  if (count == -1) return failed("wait for hold mark");
  if (count == 0) return 1;
  if (event.flags & EV_ERROR) {
    errno = (int)event.data;
    return failed("hold mark event");
  }
  return 0;
}

static int run(int argc, char **argv) {
  if (argc != 3 && argc != 6) return 2;
  if (argc == 6) {
    // Keep the disk writable and the mount read-only until this process exits.
    if (open(argv[3], O_RDWR | O_APPEND | O_CREAT, 0600) == -1) return failed("open disk");
    if (open(argv[4], O_RDONLY) == -1) return failed("open mount");
    int ready = open(argv[5], O_WRONLY | O_CREAT | O_TRUNC, 0600);
    if (ready == -1 || close(ready) == -1) return failed("mark holder ready");
  }
  return hold(argv[1], strtol(argv[2], NULL, 10));
}

int main(int argc, char **argv) {
  int status = run(argc, argv);
  fprintf(stderr, "fixture exit code: %d\n", status);
  return status;
}
