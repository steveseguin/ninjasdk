/* Copyright (c) 2025-2026 Steve Seguin. SPDX-License-Identifier: MPL-2.0 */
/* Exercise private signaling handlers without asynchronous transport timing. */
#include "vdon_sdk_internal.h"

static int candidates_added;
static int messages_sent;
static int message_channel;
static char last_message[1024];
static int record_message(int id, const char *message, int size) {
    (void)size;
    messages_sent++;
    message_channel = id;
    snprintf(last_message, sizeof(last_message), "%s", message);
    return 0;
}
static int record_candidate(int pc, const char *candidate, const char *mid) {
    (void)pc;
    (void)mid;
    if (strcmp(candidate, "valid") != 0) {
        fprintf(stderr, "stale candidate reached the transport\n");
        exit(1);
    }
    candidates_added++;
    return 0;
}

#define rtcAddRemoteCandidate record_candidate
#define rtcSendMessage record_message
#include "../src/vdon_sdk.c"
#undef rtcAddRemoteCandidate
#include "../src/vdon_signalserver.c"
#undef rtcSendMessage

#define CHECK(expr) do { if (!(expr)) { fprintf(stderr, "FAIL line %d: %s\n", __LINE__, #expr); exit(1); } } while (0)

static void test_data_first_handshake(void) {
    vdon_options opts;
    vdon_sdk *s;
    conn_t *c;
    static const char *no_stun[1];
    char sdp[8192];
    int i, n = -1;
    vdon_options_init(&opts);
    opts.turn_mode = VDON_TURN_DISABLED;
    opts.stun_servers = no_stun;
    opts.stun_server_count = 0;
    s = vdon_create(&opts, NULL, NULL); CHECK(s);
    s->publishing = 1;
    s->stream_id = vdon_strdup("camera");
    s->track_count = 1;
    vdon_track_init_defaults(&s->tracks[0].init, VDON_MEDIA_VIDEO, VDON_CODEC_VP8);
    strcpy(s->tracks[0].mid, "video");
    handle_offer_request(s, "viewer", NULL);
    c = vdon__find_conn(s, "viewer", TYPE_PUBLISHER); CHECK(c);
    CHECK(!c->tracks);
    for (i = 0; i < 100; i++) {
        n = rtcGetLocalDescription(c->pc, sdp, sizeof(sdp));
        if (n > 0) break;
        vdon__sleep_ms(10);
    }
    CHECK(n > 0 && strstr(sdp, "m=application "));
    CHECK(!strstr(sdp, "m=video ") && !strstr(sdp, "m=audio "));
    c->allow_video = 1;
    update_publisher_tracks(s, c);
    CHECK(!c->tracks); /* No info/control handshake yet. */
    vdon_destroy(s);
}

static void test_empty_info_is_sent(void) {
    vdon_sdk s = {0};
    conn_t c = {0};
    chan_t ch = {0};
    pthread_mutex_init(&s.lock, NULL);
    pthread_cond_init(&s.cond, NULL);
    c.sdk = &s;
    c.uuid = "peer";
    c.type = TYPE_PUBLISHER;
    ch.dc = 7;
    ch.conn = &c;
    ch.label = VDON_CONTROL_CHANNEL;
    messages_sent = 0;
    control_opened(&s, &c, &ch);
    CHECK(messages_sent == 1 && strcmp(last_message, "{\"info\":{}}") == 0);
    CHECK(c.info_sent);
    pthread_cond_destroy(&s.cond);
    pthread_mutex_destroy(&s.lock);
}

static void test_discovery_retries_coalesce(void) {
    vdon_sdk s = {0};
    pview_t pv = {0};
    int i;
    pthread_mutex_init(&s.lock, NULL);
    pthread_cond_init(&s.cond, NULL);
    s.ws = -1;
    s.pending_views = &pv;
    pv.sid = "camera";
    for (i = 0; i < 20; i++) replay_pending_play(&s, "camera");
    CHECK(s.jobs && s.jobs->type == JOB_VIEW_RETRY && !s.jobs->next);
    s.intentional = 1;
    replay_pending_play(&s, "camera");
    CHECK(!s.jobs);
    pthread_cond_destroy(&s.cond);
    pthread_mutex_destroy(&s.lock);
}

static void test_password_modes(void) {
    FILE *file = fopen(VDON_VECTORS_PATH, "rb");
    long size;
    char *text;
    cJSON *vectors, *c;
    CHECK(file);
    fseek(file, 0, SEEK_END); size = ftell(file); rewind(file);
    text = calloc((size_t)size + 1, 1);
    CHECK(text && fread(text, 1, (size_t)size, file) == (size_t)size);
    fclose(file);
    vectors = cJSON_Parse(text); free(text); CHECK(vectors);
    cJSON_ArrayForEach(c, jget(vectors, "passwordModes")) {
        vdon_options opts;
        vdon_sdk *s;
        char stream[128], room[32];
        vdon_options_init(&opts);
        opts.password = jstr(c, "rawPassword");
        opts.no_password = cJSON_IsTrue(jget(c, "noPassword"));
        opts.salt = jstr(c, "salt");
        s = vdon_create(&opts, NULL, NULL); CHECK(s);
        CHECK(s->has_password == cJSON_IsTrue(jget(c, "encrypted")));
        CHECK(strcmp(s->salt, jstr(c, "effectiveSalt")) == 0);
        if (s->has_password) CHECK(strcmp(s->password, jstr(c, "effectivePassword")) == 0);
        hashed_stream_id(s, "camera", stream, sizeof(stream));
        CHECK(strcmp(stream, jstr(c, "hashedStreamID")) == 0);
        if (s->has_password) {
            char phrase[1200];
            snprintf(phrase, sizeof(phrase), "room%s", s->phrase);
            vdon_generate_hash(phrase, 16, room);
        } else strcpy(room, "room");
        CHECK(strcmp(room, jstr(c, "hashedRoom")) == 0);
        vdon_destroy(s);
    }
    cJSON_Delete(vectors);
}

static void test_bye_uses_control_channel(void) {
    vdon_sdk s = {0};
    conn_t c = {0};
    chan_t channel = {0};
    cJSON *msg;
    pthread_mutex_init(&s.lock, NULL);
    s.connected = 1;
    s.ws = 10;
    c.uuid = "peer";
    c.type = TYPE_PUBLISHER;
    messages_sent = 0;
    conn_bye(&s, &c);
    CHECK(messages_sent == 0); /* No control channel: no signaling fallback. */
    channel.dc = 20;
    channel.open = 1;
    c.control = &channel;
    conn_bye(&s, &c);
    CHECK(messages_sent == 1 && message_channel == 20);
    msg = cJSON_Parse(last_message);
    CHECK(msg && cJSON_GetArraySize(msg) == 1 && cJSON_IsTrue(jget(msg, "bye")));
    cJSON_Delete(msg);
    pthread_mutex_destroy(&s.lock);
}

static void test_data_channel_offer_retains_stream_id(void) {
    vdon_sdk s = {0};
    conn_t c = {0};
    chan_t channel = {0};
    cJSON *msg;
    pthread_mutex_init(&s.lock, NULL);
    s.connected = 1;
    c.sdk = &s;
    c.uuid = "peer";
    strcpy(c.session, "session");
    c.stream_id = "camera";
    c.type = TYPE_PUBLISHER;
    channel.dc = 20;
    channel.open = 1;
    c.control = &channel;
    on_local_description(0, "v=0\r\n", "offer", &c);
    msg = cJSON_Parse(last_message);
    CHECK(msg && jstr(msg, "streamID") && strcmp(jstr(msg, "streamID"), "camera") == 0);
    CHECK(strcmp(jstr(jget(msg, "description"), "type"), "offer") == 0);
    cJSON_Delete(msg);
    on_local_description(0, "v=0\r\n", "answer", &c);
    msg = cJSON_Parse(last_message);
    CHECK(msg && !jget(msg, "streamID"));
    cJSON_Delete(msg);
    pthread_mutex_destroy(&s.lock);
}

static void test_leave_closes_signaling(void) {
    vdon_sdk s = {0};
    vdon_signal_server server = {0};
    ss_client client = {0};
    cJSON *msg = cJSON_Parse("{\"leave\":true}");
    client.room = "room";
    ss_handle(&server, &client, msg);
    CHECK(client.room && strcmp(client.room, "room") == 0);
    cJSON_Delete(msg);

    pthread_mutex_init(&s.lock, NULL);
    pthread_cond_init(&s.cond, NULL);
    s.ws = -1;
    s.connected = 1;
    s.room = vdon_strdup("room");
    s.room_intent = vdon_strdup("room");
    s.room_joined = 1;
    messages_sent = 0;
    vdon_leave_room(&s);
    CHECK(!s.connected && !s.room && !s.room_intent && s.intentional);
    CHECK(messages_sent == 0);
    pthread_cond_destroy(&s.cond);
    pthread_mutex_destroy(&s.lock);
}

static void test_ice_sessions(void) {
    vdon_sdk s = {0};
    conn_t c = {0};
    cJSON *msg;
    pthread_mutex_init(&s.lock, NULL);
    c.sdk = &s;
    c.uuid = "peer";
    c.type = TYPE_VIEWER;
    strcpy(c.session, "current");
    msg = cJSON_Parse("{\"UUID\":\"peer\",\"type\":\"local\",\"session\":\"old\",\"candidates\":[\"stale\"]}");
    /* Before SDP, retain the session and discard mismatches when draining. */
    handle_remote_candidates(&s, msg, NULL, 0);
    CHECK(s.pending_ice && strcmp(s.pending_ice->session, "old") == 0);
    queue_pending_ice(&s, "peer", "local", "current", cJSON_Parse("[\"valid\"]"));
    queue_pending_ice(&s, "peer", "local", NULL, cJSON_Parse("[\"valid\"]"));
    drain_pending_ice(&s, &c, "local");
    CHECK(!s.pending_ice && candidates_added == 2);
    s.conns = &c;
    /* Stale candidates must be rejected both before and after remote SDP. */
    handle_remote_candidates(&s, msg, NULL, 0);
    CHECK(!s.pending_ice);
    c.remote_set = 1;
    handle_remote_candidates(&s, msg, NULL, 0);
    CHECK(candidates_added == 2);
    cJSON_ReplaceItemInObjectCaseSensitive(msg, "session", cJSON_CreateString("current"));
    cJSON_ReplaceItemInObjectCaseSensitive(msg, "candidates", cJSON_Parse("[\"valid\"]"));
    handle_remote_candidates(&s, msg, NULL, 0);
    CHECK(candidates_added == 3);
    cJSON_Delete(msg);
    pthread_mutex_destroy(&s.lock);
}

static void test_join_collision(void) {
    vdon_signal_server s = {0};
    ss_client owner = {0}, other = {0};
    cJSON *msg;
    strcpy(owner.uuid, "owner");
    strcpy(other.uuid, "other");
    owner.stream_id = "taken";
    owner.next = &other;
    other.ws = -1;
    s.clients = &owner;
    msg = cJSON_Parse("{\"request\":\"joinroom\",\"roomid\":\"room\",\"streamID\":\"taken\",\"claim\":true}");
    ss_handle(&s, &other, msg);
    CHECK(!other.stream_id && !other.room && !s.directors);
    CHECK(ss_find_stream(&s, "taken") == &owner);
    cJSON_Delete(msg);
}

static void test_retired_transfer(void) {
    vdon_sdk s = {0};
    conn_t c = {0};
    chan_t ch = {0};
    inbound_t in = {0};
    pthread_mutex_init(&s.lock, NULL);
    pthread_cond_init(&s.cond, NULL);
    s.conns = &c;
    c.chans = &ch;
    ch.inbound = &in;
    pthread_mutex_lock(&s.lock);
    conn_retire(&s, &c);
    CHECK(!ch.inbound && in.done && in.err == VDON_ERR_CANCELLED);
    CHECK(!s.conns);
    while (s.jobs) {
        job_t *j = s.jobs;
        s.jobs = j->next;
        job_free(j);
    }
    pthread_mutex_unlock(&s.lock);
    pthread_cond_destroy(&s.cond);
    pthread_mutex_destroy(&s.lock);
}

static void test_room_waiters(void) {
    vdon_signal_server s = {0};
    ss_client pub = {0}, viewer = {0}, outside = {0};
    cJSON *msg;
    strcpy(pub.uuid, "publisher");
    strcpy(viewer.uuid, "viewer");
    strcpy(outside.uuid, "outside");
    pub.ws = viewer.ws = outside.ws = -1;
    pub.room = viewer.room = "room";
    outside.room = "other";
    pub.next = &viewer;
    viewer.next = &outside;
    s.clients = &pub;
    ss_queue(&s, "future", viewer.uuid);
    ss_queue(&s, "future", outside.uuid);
    msg = cJSON_Parse("{\"request\":\"seed\",\"streamID\":\"future\"}");
    ss_handle(&s, &pub, msg);
    CHECK(s.waiting && !s.waiting->next && strcmp(s.waiting->viewer_uuid, "outside") == 0);
    free(s.waiting->stream_id);
    free(s.waiting->viewer_uuid);
    free(s.waiting);
    free(pub.stream_id);
    cJSON_Delete(msg);
}

static void test_label_utf8_boundary(void) {
    const char *ends[] = {"\xc3\xa9", "\xe6\xbc\xa2", "\xf0\x9f\x98\x80"};
    size_t i;
    for (i = 0; i < sizeof(ends) / sizeof(ends[0]); i++) {
        char input[128], output[128], expected[128];
        memset(input, 'a', 99);
        strcpy(input + 99, ends[i]);
        strcpy(expected, input);
        strcat(input, "extra");
        CHECK(vdon_sanitize_label(input, output, sizeof(output)) == VDON_OK);
        CHECK(strcmp(output, expected) == 0);
    }
}

static int sender_finished;
static void *slow_sender(void *arg) {
    chan_t *ch = (chan_t *)arg;
    vdon__sleep_ms(50);
    CHECK(strcmp(ch->label, "file") == 0);
    sender_finished = 1;
    return NULL;
}

static void test_sender_lifetime(void) {
    conn_t *c = (conn_t *)calloc(1, sizeof(*c));
    chan_t *ch = (chan_t *)calloc(1, sizeof(*ch));
    c->chans = ch;
    ch->label = vdon_strdup("file");
    CHECK(pthread_create(&ch->file_thread, NULL, slow_sender, ch) == 0);
    ch->file_thread_started = 1;
    conn_free(c);
    CHECK(sender_finished);
}

static void test_turn_cache_refresh(void) {
    // This source-inclusion target has no CURL feature macro, so it exercises
    // discovery failure deterministically without reaching a public service.
    vdon_sdk s = {0};
    pthread_mutex_init(&s.lock, NULL);
    s.o.turn_mode = VDON_TURN_AUTO;
    ensure_ice_servers(&s);
    CHECK(s.turn_fetched && s.ice_count > 2);
    CHECK(s.turn_expires_at > vdon_now_ms() && s.turn_expires_at <= vdon_now_ms() + 30000);
    char **cached = s.ice_servers;
    int64_t expiry = s.turn_expires_at;
    ensure_ice_servers(&s);
    CHECK(cached == s.ice_servers && expiry == s.turn_expires_at);
    s.turn_expires_at = 1;
    ensure_ice_servers(&s);
    CHECK(s.turn_expires_at > vdon_now_ms() && s.ice_count == 4);
    s.o.turn_mode = VDON_TURN_CUSTOM;
    s.turn_expires_at = 1;
    ensure_ice_servers(&s);
    CHECK(s.turn_expires_at == 1); // Explicit custom settings never replaced by hosted discovery.
    for (int i = 0; i < s.ice_count; i++) free(s.ice_servers[i]);
    free(s.ice_servers);
    pthread_mutex_destroy(&s.lock);
}

static void test_auto_connect_error_no_leak(void) {
    vdon_options opts;
    vdon_sdk *s;
    static const char *no_stun[1];
    vdon_options_init(&opts);
    opts.host = "ws://127.0.0.1:1";
    opts.turn_mode = VDON_TURN_DISABLED;
    opts.stun_servers = no_stun;
    opts.stun_server_count = 0;
    s = vdon_create(&opts, NULL, NULL);
    CHECK(s);
    CHECK(vdon_auto_connect(s, NULL, "cam", 0, 100, NULL, 0) == VDON_ERR_INVALID);
    CHECK(!s->auto_on);
    vdon_destroy(s);
}

static int resource_events_seen;
static size_t last_resource_size;
static int file_error_events_seen;
static char last_file_error_name[64];

static void record_data_events(vdon_sdk *sdk, const vdon_event *ev, void *user) {
    (void)sdk;
    (void)user;
    if (ev->type == VDON_EVENT_RESOURCE_RECEIVED) {
        resource_events_seen++;
        last_resource_size = ev->size;
    } else if (ev->type == VDON_EVENT_FILE_TRANSFER_ERROR) {
        file_error_events_seen++;
        snprintf(last_file_error_name, sizeof(last_file_error_name), "%s", ev->file_name ? ev->file_name : "");
    }
}

static void test_zero_byte_file_and_resource_chunks_no_ub(void) {
    vdon_sdk s = {0};
    conn_t c = {0};
    chan_t ch = {0};
    inbound_t in = {0};
    pthread_mutex_init(&s.lock, NULL);
    pthread_cond_init(&s.cond, NULL);
    s.cb = record_data_events;
    c.sdk = &s;
    c.uuid = "peer";
    c.type = TYPE_VIEWER;

    /* 0-byte binary chunk on an inbound file transfer with buf == NULL must not invoke memcpy(NULL, ..., 0). */
    ch.conn = &c;
    ch.kind = CH_FILE_IN;
    ch.have_header = 1;
    ch.fid = "f0";
    ch.fname = "empty.bin";
    ch.fsize = 0;
    ch.inbound = &in;
    vdon__chan_message(&ch, "", 0);
    CHECK(in.len == 0 && in.received == 0);

    /* Resource header replacement frees prior partial buffer; 0-byte resource chunk avoids memcpy(NULL, ..., 0). */
    memset(&ch, 0, sizeof(ch));
    ch.conn = &c;
    ch.kind = CH_RESOURCE;
    resource_events_seen = 0;
    last_resource_size = 999;
    vdon__chan_message(&ch, "{\"templateName\":\"first\",\"size\":4}", -1);
    vdon__chan_message(&ch, "ab", 2);
    CHECK(ch.res_buf != NULL && ch.res_len == 2);
    vdon__chan_message(&ch, "{\"templateName\":\"empty\",\"size\":0}", -1);
    CHECK(ch.res_buf == NULL && ch.res_len == 0);
    vdon__chan_message(&ch, "", 0);
    CHECK(resource_events_seen == 1 && last_resource_size == 0);
    CHECK(ch.res_meta == NULL && ch.res_buf == NULL);

    pthread_cond_destroy(&s.cond);
    pthread_mutex_destroy(&s.lock);
}

static void test_publish_while_disconnected_does_not_stick(void) {
    vdon_sdk s = {0};
    pthread_mutex_init(&s.lock, NULL);
    pthread_cond_init(&s.cond, NULL);
    s.ws = -1;
    s.connected = 0;
    CHECK(vdon_announce(&s, "cam", NULL, NULL, 0) == VDON_ERR_NOT_CONNECTED);
    CHECK(!s.publishing && !s.stream_id);
    s.connected = 1;
    s.ws = 10;
    messages_sent = 0;
    CHECK(vdon_announce(&s, "cam", NULL, NULL, 0) == VDON_OK);
    CHECK(s.publishing && s.stream_id && strcmp(s.stream_id, "cam") == 0);
    CHECK(messages_sent == 1);
    free(s.stream_id);
    pthread_cond_destroy(&s.cond);
    pthread_mutex_destroy(&s.lock);
}

static void test_stopped_view_rejects_inflight_offer_and_clears_retry(void) {
    vdon_options opts;
    vdon_sdk *s;
    static const char *no_stun[1];
    cJSON *msg, *desc;
    vdon_options_init(&opts);
    opts.turn_mode = VDON_TURN_DISABLED;
    opts.stun_servers = no_stun;
    opts.stun_server_count = 0;
    s = vdon_create(&opts, NULL, NULL);
    CHECK(s);
    pthread_mutex_lock(&s->lock);
    schedule_view_retry(s, "cam", 60000);
    CHECK(has_job(s, JOB_VIEW_RETRY, "cam"));
    pthread_mutex_unlock(&s->lock);

    CHECK(vdon_stop_viewing(s, "cam") == VDON_OK);
    pthread_mutex_lock(&s->lock);
    CHECK(!has_job(s, JOB_VIEW_RETRY, "cam"));
    pthread_mutex_unlock(&s->lock);

    msg = cJSON_Parse("{\"streamID\":\"cam\",\"UUID\":\"pub1\",\"session\":\"s1\"}");
    desc = cJSON_Parse("{\"type\":\"offer\",\"sdp\":\"v=0\\r\\n\"}");
    handle_offer(s, "pub1", "s1", msg, desc, NULL);
    pthread_mutex_lock(&s->lock);
    CHECK(vdon__find_conn(s, "pub1", TYPE_VIEWER) == NULL);
    pthread_mutex_unlock(&s->lock);

    /* Disconnected (intentional=1) must also ignore late offers for other streams. */
    pthread_mutex_lock(&s->lock);
    s->intentional = 1;
    pthread_mutex_unlock(&s->lock);
    cJSON_ReplaceItemInObjectCaseSensitive(msg, "streamID", cJSON_CreateString("other_cam"));
    handle_offer(s, "pub2", "s2", msg, desc, NULL);
    pthread_mutex_lock(&s->lock);
    CHECK(vdon__find_conn(s, "pub2", TYPE_VIEWER) == NULL);
    pthread_mutex_unlock(&s->lock);

    cJSON_Delete(msg);
    cJSON_Delete(desc);
    vdon_destroy(s);
}

static void test_request_cancel_and_peer_retire(void) {
    /* 1) Retiring the last connection to a peer cancels pending requests for that peer only. */
    {
        vdon_sdk s = {0};
        conn_t c1 = {0}, c2 = {0};
        preq_t r1 = {0}, r2 = {0};
        pthread_mutex_init(&s.lock, NULL);
        pthread_cond_init(&s.cond, NULL);
        c1.uuid = "peer1";
        c1.type = TYPE_VIEWER;
        c2.uuid = "peer1";
        c2.type = TYPE_PUBLISHER;
        c1.next = &c2;
        s.conns = &c1;
        r1.id = "req1";
        r1.target = "peer1";
        r1.next = &r2;
        r2.id = "req2";
        r2.target = "peer2";
        s.requests = &r1;
        pthread_mutex_lock(&s.lock);
        conn_retire(&s, &c1);
        /* Second connection to peer1 is still alive: do not cancel r1 yet. */
        CHECK(!r1.done && !r2.done);
        conn_retire(&s, &c2);
        /* Last connection to peer1 retired: r1 cancelled, r2 untouched. */
        CHECK(r1.done && r1.err == VDON_ERR_CANCELLED);
        CHECK(!r2.done);
        while (s.jobs) {
            job_t *j = s.jobs;
            s.jobs = j->next;
            job_free(j);
        }
        pthread_mutex_unlock(&s.lock);
        pthread_cond_destroy(&s.cond);
        pthread_mutex_destroy(&s.lock);
    }

    /* 2) vdon__handle_file_request failure path copies file metadata before unlocking/unreffing. */
    {
        vdon_sdk s = {0};
        conn_t c = {0};
        char fid[32];
        uint8_t data[4] = {1, 2, 3, 4};
        pthread_mutex_init(&s.lock, NULL);
        pthread_cond_init(&s.cond, NULL);
        s.cb = record_data_events;
        c.sdk = &s;
        c.uuid = "peer1";
        c.type = TYPE_PUBLISHER;
        c.pc = -1; /* forces rtcCreateDataChannel to fail */
        CHECK(vdon_host_file(&s, "demo.bin", data, sizeof(data), NULL, fid, sizeof(fid)) == VDON_OK);
        file_error_events_seen = 0;
        last_file_error_name[0] = 0;
        vdon__handle_file_request(&s, &c, fid);
        CHECK(file_error_events_seen == 1 && strcmp(last_file_error_name, "demo.bin") == 0);
        CHECK(vdon_unhost_file(&s, fid) == VDON_OK);
        CHECK(s.hosted == NULL);
        pthread_cond_destroy(&s.cond);
        pthread_mutex_destroy(&s.lock);
    }
}

int main(void) {
    test_data_first_handshake();
    test_empty_info_is_sent();
    test_discovery_retries_coalesce();
    test_password_modes();
    test_leave_closes_signaling();
    test_bye_uses_control_channel();
    test_data_channel_offer_retains_stream_id();

    {
        vdon_options opts;
        vdon_options_init(&opts);
        opts.force_tcp = 1;
        vdon_sdk *unsupported = vdon_create(&opts, NULL, NULL);
        CHECK(unsupported == NULL); // Default libjuice cannot relay over TCP/TLS.
        CHECK(errno == EINVAL);
    }
    test_turn_cache_refresh();
    test_ice_sessions();
    test_join_collision();
    test_retired_transfer();
    test_sender_lifetime();
    test_room_waiters();
    test_label_utf8_boundary();
    test_auto_connect_error_no_leak();
    test_zero_byte_file_and_resource_chunks_no_ub();
    test_publish_while_disconnected_does_not_stick();
    test_stopped_view_rejects_inflight_offer_and_clears_retry();
    test_request_cancel_and_peer_retire();
    puts("review regressions passed");
    return 0;
}
