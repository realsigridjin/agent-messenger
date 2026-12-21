# KakaoTalk desktop (official Windows build under Wine) on a headless X display,
# driven by `agent-kakaotalk-desktop` (Claude computer use).
#
# The system layers (Ubuntu, Wine, X tools, Bun; ~1.1 GiB) come from Dockerfile.base,
# pinned by digest, so a new app build adds only the layers below. To build without
# access to that registry, build Dockerfile.base yourself and pass it as BASE_IMAGE.
ARG BASE_IMAGE=icn.vultrcr.com/sigrid/kakaotalk-desktop-base:00c7406@sha256:7b46f94ccd58a47627d6234fa649687c05087d4e4b871b61004b9282bb03690d
FROM --platform=linux/amd64 ${BASE_IMAGE}

# KakaoTalk is drawn at 150% (entrypoint.sh, KAKAOTALK_DESKTOP_DPI=144) so the reading model sees bigger text, and a
# 640px window needs 960px at 150%. 1280 stays the long edge, so screenshots still reach the model unscaled
# (image.ts DEFAULT_MAX_LONG_EDGE). Overrides the base image's 1280x800 without rebuilding it.
ENV SCREEN_GEOMETRY=1280x1024x24

WORKDIR /opt/agent-messenger
# Before the COPYs so a new commit reuses this layer.
RUN printf '#!/bin/sh\nexec bun /opt/agent-messenger/src/platforms/kakaotalkdesktop/cli.ts "$@"\n' > /usr/local/bin/agent-kakaotalk-desktop \
 && chmod +x /usr/local/bin/agent-kakaotalk-desktop

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts
COPY src ./src
COPY tsconfig.json ./

# entrypoint.sh is committed with mode 755, and COPY keeps it.
COPY docker/kakaotalk-desktop/entrypoint.sh /usr/local/bin/kakaotalk-desktop-entrypoint

USER 1000
VOLUME ["/data"]
EXPOSE 5900 8787
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/kakaotalk-desktop-entrypoint"]
