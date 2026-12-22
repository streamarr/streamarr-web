FROM caddy:2-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
COPY dist/ /srv/
COPY deploy/Caddyfile /etc/caddy/Caddyfile
RUN policy="$(sed -n 's/^  Content-Security-Policy:  *\([^[:space:]].*\)$/\1/p' /srv/_headers)" && \
    test -n "$policy" || { echo "Missing Content-Security-Policy" >&2; exit 1; }; \
    printf 'header Content-Security-Policy "%s"\n' "$policy" > /etc/caddy/policy && \
    rm /srv/_headers
USER 1000:1000
EXPOSE 8080 8443
