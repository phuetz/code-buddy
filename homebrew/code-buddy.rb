# Homebrew formula for Code Buddy CLI
# Install: brew tap phuetz/code-buddy && brew install code-buddy

class CodeBuddy < Formula
  desc "Multi-provider AI coding agent for the terminal"
  homepage "https://github.com/phuetz/code-buddy"
  # The candidate is 2.3.0; this formula intentionally installs published 2.2.0.
  # Pin a published release. Update URL and checksum together after a release.
  url "https://registry.npmjs.org/@phuetz/code-buddy/-/code-buddy-2.2.0.tgz"
  sha256 "aedfe2effdab5da1c6f41ebd856fe875406145b6fe8cf3d747f94a3beef233e9"
  license "BUSL-1.1"

  depends_on "node@22"

  def install
    system "npm", "install", *Language::Node.std_npm_install_args(libexec)
    bin.install_symlink Dir["#{libexec}/bin/*"]
  end

  def caveats
    <<~EOS
      Run `buddy login` for ChatGPT OAuth, or `buddy onboard` to choose a provider.
      API keys such as OPENAI_API_KEY and GROK_API_KEY are also supported.
      Run `buddy doctor` to check your configuration.
    EOS
  end

  test do
    assert_equal version.to_s, shell_output("#{bin}/buddy --version").strip
  end
end
