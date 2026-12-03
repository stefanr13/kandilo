package com.kandilo.app;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.firebase.appcheck.FirebaseAppCheck;

@CapacitorPlugin(name = "KandiloAppCheck")
public class KandiloAppCheckPlugin extends Plugin {
    @PluginMethod
    public void getLimitedUseToken(PluginCall call) {
        try {
            // Replay-protected Functions require a fresh limited-use token.
            FirebaseAppCheck.getInstance().getLimitedUseAppCheckToken()
                .addOnSuccessListener(token -> {
                    JSObject result = new JSObject();
                    result.put("token", token.getToken());
                    result.put("expireTimeMillis", token.getExpireTimeMillis());
                    call.resolve(result);
                })
                .addOnFailureListener(error -> call.reject("Device attestation failed. Please retry on a supported device."));
        } catch (IllegalStateException error) {
            call.reject("Firebase Android configuration is missing.");
        }
    }
}
