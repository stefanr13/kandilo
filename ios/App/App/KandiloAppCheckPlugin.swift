import Capacitor
import FirebaseCore
import FirebaseAppCheck

class KandiloAppCheckProviderFactory: NSObject, AppCheckProviderFactory {
    func createProvider(with app: FirebaseApp) -> AppCheckProvider? {
        return AppAttestProvider(app: app)
    }
}

@objc(KandiloAppCheckPlugin)
public class KandiloAppCheckPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "KandiloAppCheckPlugin"
    public let jsName = "KandiloAppCheck"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getLimitedUseToken", returnType: CAPPluginReturnPromise)
    ]

    @objc func getLimitedUseToken(_ call: CAPPluginCall) {
        guard FirebaseApp.app() != nil else {
            call.reject("Firebase iOS configuration is missing.")
            return
        }
        // Do not substitute cached/session tokens: Functions consumes each
        // attestation on replay-protected writes.
        AppCheck.appCheck().limitedUseToken { token, error in
            guard error == nil, let token = token else {
                call.reject("Device attestation failed. Please retry on a supported device.")
                return
            }
            call.resolve([
                "token": token.token,
                "expireTimeMillis": token.expirationDate.timeIntervalSince1970 * 1000
            ])
        }
    }
}

class KandiloViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(KandiloAppCheckPlugin())
    }
}
