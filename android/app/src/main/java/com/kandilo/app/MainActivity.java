package com.kandilo.app;

import com.getcapacitor.BridgeActivity;
import android.os.Bundle;
import android.content.pm.ApplicationInfo;
import com.google.firebase.appcheck.FirebaseAppCheck;
import com.google.firebase.appcheck.debug.DebugAppCheckProviderFactory;
import com.google.firebase.appcheck.playintegrity.PlayIntegrityAppCheckProviderFactory;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(KandiloAppCheckPlugin.class);
        try {
            boolean debug = (getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
            FirebaseAppCheck.getInstance().installAppCheckProviderFactory(debug
                ? DebugAppCheckProviderFactory.getInstance()
                : PlayIntegrityAppCheckProviderFactory.getInstance());
        } catch (IllegalStateException error) {
            // Keep the shell available; the bridge rejects attestation requests
            // explicitly when the Firebase configuration is missing.
        }
        super.onCreate(savedInstanceState);
    }
}
