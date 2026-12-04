"""Make llama.rn 0.12.9 build against React Native 0.88 on iOS.

React Native 0.88 removed the legacy bridge class RCTCxxBridge, which llama.rn's `install` method
uses to reach the JavaScript runtime. React Native's replacement is the RCTTurboModuleWithJSIBindings
protocol: it calls installJSIBindingsWithRuntime:callInvoker: on the JS thread when the module is
created. llama.rn's JavaScript only calls `install` when global.llamaInitContext is missing, so with
the bindings installed by that hook, `install` is never needed.

Usage: python3 patch-llama-rn.py <path to node_modules/llama.rn>
"""
import pathlib
import sys

root = pathlib.Path(sys.argv[1]) / "ios"


def patch(path, old, new):
    text = path.read_text()
    if new in text:
        print(f"{path.name}: already patched")
        return
    if text.count(old) != 1:
        sys.exit(f"{path.name}: expected text not found exactly once; llama.rn changed, patch needs updating")
    path.write_text(text.replace(old, new))
    print(f"{path.name}: patched")


header = root / "RNLlama.h"
patch(
    header,
    "#import <ReactCommon/RCTTurboModule.h>\n",
    "#import <ReactCommon/RCTTurboModule.h>\n#import <ReactCommon/RCTTurboModuleWithJSIBindings.h>\n",
)
patch(
    header,
    "@interface RNLlama : NSObject <RCTBridgeModule>",
    "@interface RNLlama : NSObject <RCTBridgeModule, RCTTurboModuleWithJSIBindings>",
)

impl = root / "RNLlama.mm"
text = impl.read_text()
if "installJSIBindingsWithRuntime" in text:
    print("RNLlama.mm: already patched")
    sys.exit(0)
start = text.index("RCT_EXPORT_METHOD(install:")
end = text.index("- (void)invalidate {")
impl.write_text(
    text[:start]
    + """// Patched for React Native 0.88, which has no RCTCxxBridge: the bindings are installed by
// installJSIBindingsWithRuntime:callInvoker: below when the module is created.
- (void)installJSIBindingsWithRuntime:(facebook::jsi::Runtime &)runtime
                          callInvoker:(const std::shared_ptr<facebook::react::CallInvoker> &)callInvoker
{
    rnllama_jsi::installJSIBindings(runtime, callInvoker);
}

RCT_EXPORT_METHOD(install:(RCTPromiseResolveBlock)resolve
                 withRejecter:(RCTPromiseRejectBlock)reject)
{
    resolve(@false);
}

"""
    + text[end:]
)
print("RNLlama.mm: install method replaced")
