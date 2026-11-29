abi <abi/4.0>,
include <tunables/global>

# The package installs this executable under /opt, owned by root. This permits
# Chromium's user-namespace sandbox without a system-wide sysctl change.
profile "${executable}" "/opt/${sanitizedProductName}/${executable}" flags=(unconfined) {
  userns,
  include if exists <local/${executable}>
}
