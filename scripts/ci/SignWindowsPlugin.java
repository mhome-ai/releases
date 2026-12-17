// SPDX-License-Identifier: Apache-2.0
import com.ssl.code.signing.tool.CodeSignTool;
import java.io.OutputStream;
import java.io.PrintStream;

final class SignWindowsPlugin {
    private static String credential(String key) {
        String value = System.getenv(key);
        if (value == null || value.isBlank()) throw new IllegalStateException("Missing " + key);
        return value;
    }

    public static void main(String[] args) throws Exception {
        if (args.length != 1) throw new IllegalArgumentException("One Windows executable is required");
        // Supply credentials to the in-process CLI. The vendor CLI may echo
        // invalid arguments, so leave user-facing diagnostics to the verifier.
        System.setOut(new PrintStream(OutputStream.nullOutputStream()));
        System.setErr(new PrintStream(OutputStream.nullOutputStream()));
        CodeSignTool.main(new String[] {
            "sign", "-username=" + credential("SSL_COM_USERNAME"),
            "-password=" + credential("SSL_COM_PASSWORD"),
            "-credential_id=" + credential("SSL_COM_CREDENTIAL_ID"),
            "-totp_secret=" + credential("SSL_COM_TOTP_SECRET"),
            "-input_file_path=" + args[0], "-override"
        });
    }
}
