# Linux 宿主测试环境: Node + Xvfb(X11) + zenity / xclip / xdotool / ImageMagick。删掉 ps 命令: 进程查询要走 /proc
# (不能 purge procps: zenity 的依赖链会被一起卸掉)
FROM node:25-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends xvfb zenity xclip xdotool imagemagick dbus-x11 fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/* && rm -f /bin/ps /usr/bin/ps
RUN useradd -m -d /work/tester tester
USER tester
WORKDIR /work/tester
