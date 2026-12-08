#define _GNU_SOURCE
#include <wayland-client.h>
#include <sys/socket.h>
#include <sys/prctl.h>
#include <signal.h>
#include <unistd.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "lock.h"

static uint32_t global_name;
static struct hyprland_lock_notification_v1 *watch;
static void transition(void *d, struct hyprland_lock_notification_v1 *w) {
    (void)d; (void)w; _exit(3); /* any transition ends the lease; never revive on unlock */
}
static const struct hyprland_lock_notification_v1_listener events = {transition, transition};
static void add(void *d, struct wl_registry *r, uint32_t name, const char *iface, uint32_t version) {
    (void)d;
    if (strcmp(iface, hyprland_lock_notifier_v1_interface.name)) return;
    if (watch || !version) _exit(4);
    global_name = name;
    struct hyprland_lock_notifier_v1 *manager = wl_registry_bind(r,name,&hyprland_lock_notifier_v1_interface,1);
    watch = hyprland_lock_notifier_v1_get_lock_notification(manager);
    hyprland_lock_notification_v1_add_listener(watch,&events,NULL);
}
static void removed(void *d, struct wl_registry *r, uint32_t name) {
    (void)d; (void)r; if (name == global_name) _exit(4);
}
static const struct wl_registry_listener registry_events = {add, removed};
int main(int argc, char **argv) {
    if (prctl(PR_SET_PDEATHSIG,SIGTERM) || getppid()==1) return 1;
    if (argc != 3 || !getuid() || getuid()!=geteuid() || getenv("WAYLAND_SOCKET")) return 1;
    struct wl_display *d = wl_display_connect(argv[1]);
    if (!d) return 1;
    struct ucred peer;
    socklen_t n=sizeof(peer);
    if (getsockopt(wl_display_get_fd(d),SOL_SOCKET,SO_PEERCRED,&peer,&n) ||
        peer.uid!=getuid() || peer.pid<=0 || peer.pid!=atoi(argv[2])) return 2;
    wl_registry_add_listener(wl_display_get_registry(d),&registry_events,NULL);
    if (wl_display_roundtrip(d)<0 || !watch || wl_display_roundtrip(d)<0) return 4;
    puts("subscribed"); fflush(stdout);
    while (wl_display_dispatch(d)>=0) {}
    return 5;
}
