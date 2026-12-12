#define _GNU_SOURCE
#include <arpa/inet.h>
#include <dlfcn.h>
#include <errno.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

/*
 * Holds the process inside connect() to a loopback address until the test
 * has rebound that port to a different local user. The real handshake then
 * lands on whoever is listening after the hold, which is the window between
 * a peer check and a later use of the same port.
 */
static int (*real_connect)(int, const struct sockaddr *, socklen_t);
static int hold_fd = -1;
static int go_fd = -1;

static void init_fds(void) {
  const char *hold;
  const char *go;
  if (hold_fd >= 0) {
    return;
  }
  hold = getenv("LISTENER_HOLD_FD");
  go = getenv("LISTENER_GO_FD");
  if (hold == NULL || go == NULL) {
    return;
  }
  hold_fd = atoi(hold);
  go_fd = atoi(go);
}

static int loopback_port(const struct sockaddr *addr, int *family, unsigned *port) {
  if (addr->sa_family == AF_INET) {
    const struct sockaddr_in *in = (const struct sockaddr_in *)addr;
    if (in->sin_addr.s_addr != htonl(INADDR_LOOPBACK)) {
      return 0;
    }
    *family = 4;
    *port = ntohs(in->sin_port);
    return 1;
  }
  if (addr->sa_family == AF_INET6) {
    const struct sockaddr_in6 *in6 = (const struct sockaddr_in6 *)addr;
    if (!IN6_IS_ADDR_LOOPBACK(&in6->sin6_addr)) {
      return 0;
    }
    *family = 6;
    *port = ntohs(in6->sin6_port);
    return 1;
  }
  return 0;
}

static int write_all(int fd, const char *buf, size_t len) {
  size_t off = 0;
  while (off < len) {
    ssize_t n = write(fd, buf + off, len - off);
    if (n < 0) {
      if (errno == EINTR) {
        continue;
      }
      return -1;
    }
    off += (size_t)n;
  }
  return 0;
}

int connect(int sockfd, const struct sockaddr *addr, socklen_t len) {
  int family = 0;
  unsigned port = 0;

  if (real_connect == NULL) {
    real_connect = dlsym(RTLD_NEXT, "connect");
  }
  init_fds();
  if (hold_fd >= 0 && go_fd >= 0 && addr != NULL && loopback_port(addr, &family, &port)) {
    char line[64];
    int n = snprintf(line, sizeof line, "%d %u\n", family, port);
    char ack = 0;
    if (n > 0 && write_all(hold_fd, line, (size_t)n) == 0) {
      while (read(go_fd, &ack, 1) < 0 && errno == EINTR) {
      }
    }
  }
  return real_connect(sockfd, addr, len);
}
