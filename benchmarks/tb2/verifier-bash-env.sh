# Harbor invokes tests as a Bash subshell. BASH_ENV runs again for test.sh.
# Rewrite sources once per Bash process. The original command and assertions
# stay unchanged. The host-mounted file never enters the task's /tests directory.
# Minimal Ubuntu images lack CA roots, so use HTTP for apt transport. Apt still
# validates signed repository metadata and package hashes.
if [ -z "${__FUSION_TB2_APT_CONFIGURED:-}" ] && [ -n "${TB2_VERIFIER_UBUNTU_MIRROR:-}" ]; then
    __FUSION_TB2_APT_CONFIGURED=1
    __fusion_ubuntu_mirror=${TB2_VERIFIER_UBUNTU_MIRROR#https://}
    __fusion_ubuntu_mirror=http://${__fusion_ubuntu_mirror#http://}
    __fusion_ports_mirror=${TB2_VERIFIER_PORTS_MIRROR:-${TB2_VERIFIER_UBUNTU_MIRROR%/}-ports}
    __fusion_ports_mirror=${__fusion_ports_mirror#https://}
    __fusion_ports_mirror=http://${__fusion_ports_mirror#http://}
    if command -v apt-get >/dev/null 2>&1 && [ -d /etc/apt ]; then
        if [ -w /etc/apt ] || [ -w /etc/apt/sources.list ] 2>/dev/null || [ -w /etc/apt/sources.list.d ] 2>/dev/null; then
            __fusion_apt_changed=0
            for __fusion_apt_source in /etc/apt/sources.list /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources; do
                if [ -f "$__fusion_apt_source" ] && [ -w "$__fusion_apt_source" ]; then
                    sed -i \
                        -e "s|http://archive.ubuntu.com/ubuntu/|${__fusion_ubuntu_mirror%/}/|g" \
                        -e "s|https://archive.ubuntu.com/ubuntu/|${__fusion_ubuntu_mirror%/}/|g" \
                        -e "s|http://security.ubuntu.com/ubuntu/|${__fusion_ubuntu_mirror%/}/|g" \
                        -e "s|https://security.ubuntu.com/ubuntu/|${__fusion_ubuntu_mirror%/}/|g" \
                        -e "s|http://ports.ubuntu.com/ubuntu-ports/|${__fusion_ports_mirror%/}/|g" \
                        -e "s|https://ports.ubuntu.com/ubuntu-ports/|${__fusion_ports_mirror%/}/|g" \
                        "$__fusion_apt_source"
                    __fusion_apt_changed=1
                fi
            done
            if [ "$__fusion_apt_changed" = 1 ]; then
                printf '%s\n' "[tb2-verifier] Ubuntu mirror: $TB2_VERIFIER_UBUNTU_MIRROR" >&2
            fi
        else
            printf '%s\n' '[tb2-verifier] apt sources are not writable; using task defaults' >&2
        fi
    fi
fi
